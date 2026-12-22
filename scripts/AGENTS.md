# Scripts Guide

## Ownership Map

- Tests: `run-vitest.mjs`; follow [testing skill](../.agents/skills/openclaw-testing/SKILL.md) + [test-authoring skill](../.agents/skills/test-audit/SKILL.md).
- Package scripts and CI use `run-oxlint.mjs` and `run-tsgo.mjs`. `check-changed.mjs` runs checks. Only `changed-lanes.mjs` classifies paths.
- Knip for commands and dynamic children: [Before You PR](../CONTRIBUTING.md#before-you-pr). Pair generators and verification with `*:gen` / `*:check` scripts.
- Before changing `pr` / `pr-lib`, read the relevant contracts: [preparation and gate bindings](../contributing/reference/scripts/pr-preparation.md), [supervision, locks and dependencies](../contributing/reference/scripts/pr-tooling.md) and [GitHub/Octopool transport](../contributing/reference/scripts/github-transport.md).
- `pr-lib` owns merge policy and outcomes. Read [admission](../contributing/reference/scripts/merge-admission.md), [recovery](../contributing/reference/scripts/merge-recovery.md) or [prior-CI admin admission](../contributing/reference/scripts/prior-ci.md) for your operation.
- Read [remote gates](../contributing/reference/scripts/remote-gates.md) before changing `crabbox-wrapper.mjs` capsules or `.github/actions/prepare-testbox-shell` shell/cwd. Operate via [Crabbox](https://github.com/openclaw/agent-skills/blob/main/skills/crabbox/SKILL.md).

## Wrapper Rules

- Follow the [source-comment rule](../AGENTS.md#design) in wrapper code. Preserve executable shebangs and directives consumed by tools such as ShellCheck.
- macOS only: use `#!/bin/bash`, Bash 3.2 syntax and direct or `/bin/bash` invocation, including fixtures. Register in `nativeScripts` in `test/scripts/build-and-run-mac.test.ts`.
- Portable scripts and sourced helpers: copy that test's Darwin Bash 5.3+ re-exec guard before heredocs/here-strings. Register in `portableScripts`. If stdin/sourced installers can't replay, request `/bin/bash`.
- Use `scripts/run-vitest.mjs` or `pnpm test ...`. Bare `vitest ...` watches without `run` or `--run`.
- `scripts/lib/` planner changes: run affected tests and `node scripts/run-tsgo.mjs -p test/tsconfig/tsconfig.test.root.tooling.json --incremental`. `pnpm tsgo:scripts` misses test callers.
- macOS CI: run `test/scripts/ci-workflow*.test.ts` including failure collection, `ci-swift-cache-lifetime.test.ts`, `macos-native-test-launch.test.ts` and `scripts/check-workflows.mts`.
- Small lint runs: `node scripts/run-oxlint.mjs --tsconfig <matching config> <files...>`, not `pnpm lint`.

## TypeScript Syntax

- Keep `scripts/**` TypeScript Node-erasable (`pnpm check:script-erasability`). Opt into native execution only when Node resolves the entire import tree. Keep `tsx` for source runtimes, frozen checkouts, aliases and tsconfig paths.

## PR Safety

- Follow [maintainer workflow](../.agents/skills/openclaw-pr-maintainer/SKILL.md) and [landing gates](../.agents/skills/openclaw-pr-maintainer/references/landing.md). Default: `merge-run --auto-merge`. Pending admission proves neither checks nor merge.
- Land only through canonical/origin-main wrappers. Preserve trust, operation locks, exact-head review/gate bindings, live authority and Octopool rewrite protection. Never substitute raw `gh`.
- Join mutating children before return. Drained failures unlock automatically. For interrupted or uncertain locks verify no children remain before the reported exact-OID `scripts/pr lock-recover`. Never delete lock refs.
- Never edit `lifetime.sqlite` or delete cache entries. Release holds only via reviewed `scripts/pr dependency-hold-release`.
- Preserve journals, preparation evidence, receipts and captures. Never push or clear `refs/openclaw/pr-merge-outcomes/<PR>`. Failure, elapsed time, process absence or an open PR never prove non-execution.
- Investigate accepted, pending or uncertain writes through [native recovery](../contributing/reference/scripts/merge-recovery.md). Authority covers investigated same-scope recovery only. Never bypass gates, change methods or blindly retry.
- Confirm merge receipt before comments or ownership-checked cleanup. Attempt completion comments once, reconcile by marker. Keep unresolved worktrees and captures. Never delete recreated branches by name.

## Execution Gotchas

- Use registry dependencies by default. Keep [on-demand fs-safe vendoring](vendor-fs-safe.md) local. Missing dependencies in a trusted normal checkout: `pnpm install --frozen-lockfile`, then retry once.
- `pnpm format` uses pinned Bun locally with oxfmt fallback. Force `OPENCLAW_FORMAT_TOOL=oxfmt` for oxfmt. Preserve CI parity and generated-artifact oxfmt gates ([callers](README.md#formatting-and-lint-selection)).
- Scope tests and repository `tsgo` lanes with `pnpm changed:lanes --json`. With ready dependencies use `node scripts/run-vitest.mjs` to avoid reconciliation.
