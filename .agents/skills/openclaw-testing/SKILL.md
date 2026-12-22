---
name: openclaw-testing
description: Choose what to verify, which OpenClaw tests to keep or add, and how to run checks or diagnose failures.
---

# OpenClaw Testing

## What to keep

Verify user-visible changes in the actual product. Repeat the affected flow and recovery with the same inputs, using the real Gateway, channel or [Control UI](../control-ui-e2e/SKILL.md) when that boundary matters. Report what happened in the PR. A demonstration need not become a permanent suite.

For a fix, show a regression that fails on the original defect, not on setup, and passes after the repair. Cite an existing test if it does both. Otherwise commit the cheapest regression that does. Report any gap in baseline evidence.

Before adding a test, name the failure existing coverage misses. Extend an existing case or fixture first. A new function or a type guarantee alone needs no runtime test. Add another layer only for a distinct failure, such as a caller passing the wrong input to a working helper.

- Writing tests: [boundaries, fixtures and cost](../../../contributing/help/testing/writing-tests.md#prove-behavior-at-the-owning-boundary).
- Auditing or removing existing coverage: [test audit](../test-audit/SKILL.md).

## Proof policy

- **PR CI owns broad proof.** With publication authority, mark ready once required build and focused checks pass.
- **Local host unqualified and remote capacity unavailable:** with publication authority, open a draft. Name the missing build and capacity gap. Require exact-head CI build success before ready or merge. No authority, credential, trust, owner or merge gate changes.
- Drafts skip automatic CI. For trusted canonical PRs targeting `main`, maintainers can run `scripts/pr ci-dispatch <PR>`. Verify the pushed checkout SHA and successful `build-artifacts` coverage. Skips and workflow-ref SHAs prove nothing. `build:ci-artifacts` omits full declarations. Keep gaps pending, link the run and follow normal ready-PR gates. Keep untrusted builds secretless.
- **Before PR, prove narrowly:** touched tests with
  `pnpm test <file> --maxWorkers=1`, targeted typecheck, lint, format.
  Prefer local proof for trusted, bounded work when dependencies and current
  host capacity are qualified. Local execution is optional: a focused command
  can still load a large compiler graph or expand to broad lanes.
- **Choose remote proof deliberately.** Use PR CI for broad proof; Crabbox/Testbox
  may cover expensive checks, a busy or unqualified local host, another OS/device,
  live providers/channels, long E2E, or heavy benchmarks. Acquire only when the
  command is ready and capacity is granted promptly. If queued, stop only the
  task-owned allocation; use PR CI or a safe local scope. Keep uncovered
  platform-specific proof pending. Never force heavy work onto a busy machine
  or chain providers. Use the smallest profile proven for the selected workload.
- Never rerun or re-push just for green. Use [CI failures](#ci-failures) before attribution.
- Reuse valid proof; complete required gates within user/host limits. Broaden
  or repeat for changed inputs, failures or named risks. Report gaps.
- Follow scoped `AGENTS.md`.

## Select the proof

- Runtime defect: reproduce real entry point; rerun it + relevant siblings.
- Update, Doctor, config or state change: verify an upgrade from latest stable.
- Trusted source: use `pnpm changed:lanes --json` to select lanes; `pnpm check:changed` is optional.
- Public SDK/plugin contract: representative consumers, not all-plugin sweep.
- Build output, lazy imports, package boundaries: include `pnpm build` or the
  repository CI build that covers the changed contract. Record uncovered
  packaging/platform/declaration requirements. Required full package or release
  builds still need their matching proof.
- Workflow: `git diff --check` + `pnpm check:workflows`.
- Docs only: relevant docs/link/format checks + `git diff --check`; no runtime tests.

- Read on demand: [local commands](../../../contributing/reference/test.md),
  [Crabbox](https://github.com/openclaw/agent-skills/blob/main/skills/crabbox/SKILL.md), [OpenClaw remote setup](../../../contributing/reference/test/remote-proof.md),
  [package/Docker proof](references/package-and-docker.md),
  [release CI](../release-openclaw-ci/SKILL.md),
  [plugin release matrix](../release-openclaw-plugin-testing/SKILL.md),
  [Docker authoring](../openclaw-docker-e2e-authoring/SKILL.md), channel skill/
  [Control UI E2E](../control-ui-e2e/SKILL.md)/[iOS E2E](../ios-e2e/SKILL.md).
- An isolated mock-Gateway harness is valid channel boundary proof; state live
  gaps. Prove user-visible behavior through the real flow when feasible;
  external APIs require live contract proof. Read the scoped channel/platform
  guide for live-channel or native-app work. Telegram claims require
  [Test Server userbot proof with Convex-leased credentials](../telegram-e2e-userbot/SKILL.md).
  Platform claims require real-device evidence; macOS permission proof requires
  a stable [signed app](../../../docs/platforms/mac/signing.md#permission-evidence).
- Release proof: preserve candidate/Tooling SHAs; never grants publication authority.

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

- PR CI fails → `pnpm test:ci-failed <pr>`; read pre-existing/new/unknown classification.
- Investigate unknown failures. Fix new failures and rerun affected tests with `pnpm test:ci-failed <pr> --run` on a host allowed by [source and state boundaries](#source-and-state-boundaries). Push once when authorized and passing.
- `--run` enables `OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE=1`: collect ordinary failures across selected configs, while infrastructure failures still stop; use the same opt-in for manual focused reruns.
- Pre-existing failures: [failure-table landing rule](../openclaw-pr-maintainer/references/landing.md#red-main-and-inherited-failures). Matching signatures ≠ job-name-only attribution.
- Never `gh run rerun` to chase green; never local full suite for CI repair.
- Bind diagnosis to exact SHA + job. Fetch failed logs once; prefer exact run/job
  state over stale PR rollups.
- Distinguish product, harness, infrastructure, credentials, superseded-run
  cancellation. Snapshots pass macOS/fail CI: reproduce Linux/Node bytes before
  regenerating.

### Baseline and expected-failure exceptions

Implementers may approve narrow baseline, snapshot, ignore or expected-failure entries only after verifying each against source and recording its reason in the PR. Blanket or unverified exceptions require approval. Never mask regressions or user-data changes. Exact shrink-only updates are maintenance. See the [cost budget](../../../contributing/help/testing/writing-tests.md#cost-budget).

For module mocks, follow the
[fixture contract](../../../contributing/help/testing/fixtures.md#module-mocks-and-export-completeness).
When an isolation annotation retires an existing baseline entry, commit the annotation and corresponding baseline removal together.
Inspect the full baseline diff because `--prune` scans the whole checkout.
Verify the updated baseline with a guard run without `--prune`.

### Test failure policy

- Failures = defects. Bounded reproduction attempt (same shard order first);
  identify owner; fix product, fixture, shared-state, ordering bugs.
- Proven repair: follow [what to keep](#what-to-keep). Cite another owner's fix when applicable.
- Safe fix cannot be established/completed: record original failure, attempts,
  evidence and uncertainty in the task or PR. Passing replay ≠ proven fix.
- Optional gaps do not block landing. Required gates still apply: repair PR-caused failures and treat unknowns as PR-caused until [attributed](../openclaw-pr-maintainer/references/landing.md#red-main-and-inherited-failures).
- Never hide failures with retries, weaker assertions, broader mocks, altered
  baselines.
- Flake fixes must hold on very slow and very fast machines: wait on the real
  completion condition, not elapsed time. A longer timeout is only a quick unblock.
