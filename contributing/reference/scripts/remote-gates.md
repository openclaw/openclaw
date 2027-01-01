---
summary: "Optional remote PR gate contracts and Testbox execution-workspace ownership"
read_when:
  - Maintaining remote PR gates or diagnosing a Testbox execution-workspace mismatch
title: "Remote PR gates"
---

# Remote PR gates

Use PR CI for broad proof. Prefer focused local checks for trusted, bounded work when dependencies and current host capacity are qualified; local execution is optional. Deliberate remote proof can cover expensive checks, a busy or unqualified local host, another OS/device, live providers/channels, long E2E, or heavy benchmarks. Acquire when the command is ready and use the smallest proven profile. If queued, stop only task-owned allocation and use PR CI or a safe local scope; keep uncovered platform-specific proof pending. Never force heavy local checks or chain provider fallbacks. Keep untrusted code in secretless isolation, credentials scoped, and Gateway/state isolated. Read CI failure classification before attributing a red; never rerun or re-push just for green.

For AWS work through `crabbox-wrapper.mjs`, use a bounded `warmup --ttl` and then `run --id` when the workload permits lease reuse. A one-shot AWS run uses automatic cleanup or `--stop-after always`. The wrapper rejects retention flags and conditional cleanup for newly created one-shot AWS leases.

## Testbox command checkout

- `.github/actions/prepare-testbox-shell` owns the Testbox shell/working-directory contract. Noninteractive login shells preserve the caller-selected directory; hydration adapts only the known Blacksmith interactive-SSH auto-`cd` and probes exact physical cwd before ready registration. Do not force nested shells into `GITHUB_WORKSPACE` or the transport checkout.
- The Testbox Corepack launcher retains the prepared `COREPACK_HOME`, `PNPM_CONFIG_STORE_DIR`, and `PNPM_CONFIG_CACHE_DIR` as defaults for SSH commands. Both `pnpm` and `corepack pnpm` reuse hydration caches; explicit command environment overrides still take precedence. Dependency reconciliation preserves the selected pnpm launcher when adding the pinned Node directory to `PATH`.
- Raw Crabbox payloads start in the synchronized transport checkout. `crabbox-wrapper.mjs` instead verifies/applies its source capsule and reconciles dependencies in the prepared execution workspace before running the payload. Preserve that intentional receiver handoff; its pathname alone does not identify stale source. Verify selected source bytes/patch as well as directory, and stop/re-warm leases when preparation changes.

Testbox commands with a payload compare native uploads against the selected source commit.
Committed changes still travel in the verified bundle, so an older local `origin/main`
does not turn a small dirty change into a full upload. `check` and `check:changed`
commands, bare runs, and `--sync-only` retain their captured comparison base.

Ordinary Linux AWS and Boat runs use the same verified source capsule before the payload. The receiver keeps the native transport Git directory aside while the selected source installs dependencies and runs the payload, then restores it after the payload process group stops. This preserves the Git identity and native sync metadata required by a later `run --id`. Source bytes, modes, caches, and artifacts remain in place. If child shutdown remains unverified, or the receiver is killed before cleanup, temporary Git state remains available for recovery. Native hydration supplies Node before the receiver runs; `--no-hydrate`, `--sync-only`, `--no-sync`, and `--fresh-pr` retain their native source behavior.

AWS and Boat disposable transport checkouts use the captured base for native Git seeding, while the capsule retains the selected source commit and dirty bytes. This allows an origin that lacks the selected local commit to seed the base without changing the payload source. Retained Boat claims are restored to the caller checkout after staged execution. If a claim carries a deletion receipt bound to the temporary checkout, the wrapper preserves both for a stop retry from that checkout.

## Optional remote gate modes

For Node-only Boat work, set `CRABBOX_ACTIONS_JOB=hydrate-node` when running
`scripts/crabbox-wrapper.mjs run`. This skips Chromium, WebKit, and their system
dependencies while retaining Node, pnpm, workspace permissions, and readiness
setup. For example:

```sh
CRABBOX_ACTIONS_JOB=hydrate-node node scripts/crabbox-wrapper.mjs run -- pnpm test test/scripts/crabbox-hydrate-dependencies.test.ts --maxWorkers=1
```

The `changed` job preset selects `hydrate-node` for `pnpm check`, which runs
static checks without launching browsers.

The default `hydrate` job still installs both browsers. Use a fresh lease with
default hydration for browser tests; keep the selected job unchanged when
reusing a lease. Explicit hydration also accepts `crabbox actions hydrate --job
hydrate-node`.

- Unset `OPENCLAW_PR_GATES_REMOTE` defaults to `github`: preparation records `github_pending` and defers broad proof to PR CI. Explicit `OPENCLAW_PR_GATES_REMOTE=github` is equivalent. Select `OPENCLAW_PR_GATES_REMOTE=local` for the old full local gates only when explicitly needed. `OPENCLAW_TESTBOX=1` with an unset remote selector retains its completed hosted-proof semantics; an explicit conflicting selector still fails.
- `OPENCLAW_PR_GATES_REMOTE=boat` runs ordered `pnpm build`, `pnpm check --base <captured-fork-base>`, and full-suite `pnpm test` in one Boat Linux source capsule through `scripts/crabbox-wrapper.mjs`. No package gate runs in the local prep checkout; docs-only changes skip `pnpm test`. This explicit mode requests the `fast` size (8 vCPUs / 16 GB), a 60-minute maximum lease lifetime, a 15-minute idle limit, and cleanup on success or failure. A passing workload counts only after Crabbox confirms lease cleanup. The `ascii-box` provider, `cbx_` lease, and `run_` run ID are recorded in `.local/gates.env` and `.local/prep.md`. It uses the same validated scheduling controls as Testbox below. Keep contributor/fork code on secretless CI or sanitized AWS unless a maintainer explicitly approves credentialed execution. This mode does not change ordinary PR CI or replace ARM, native Windows, or prepared-build Testboxes.
- `OPENCLAW_PR_GATES_REMOTE=testbox` runs ordered `pnpm build`, `pnpm check --base <captured-fork-base>`, and full-suite `pnpm test` gates in one isolated Blacksmith Testbox source capsule through `scripts/crabbox-wrapper.mjs` (same delegation as `check:changed`). The capsule owns dependency installation; no package gate runs in the local prep checkout. Docs-only changes still skip `pnpm test`. The `tbx_` lease id and Actions run URL land in `.local/gates.env` (`REMOTE_GATES_*`) and `.local/prep.md`. Use it deliberately for expensive or environment-specific proof, with capacity granted promptly; if queued, stop only the task-owned allocation and use PR CI or a safe local scope. Never chain Testbox, AWS, and Hetzner fallbacks; contributor/fork code stays on secretless CI or sanitized AWS unless a maintainer explicitly approves credentialed execution.
  Explicit `OPENCLAW_TEST_PROJECTS_PARALLEL` and `OPENCLAW_VITEST_MAX_WORKERS` values are validated as positive integers and forwarded to the remote test command. Empty values preserve the remote scheduler defaults; other caller environment variables are not forwarded by this adapter.
- `OPENCLAW_PR_GATES_REMOTE=crabbox-aws` is an explicit active-org-admin mode, never a queue fallback or the default. `prepare-gates` records a pending handle; after `prepare-push` proves the exact remote head, `scripts/pr-lib/ci-dispatch.mjs --backend crabbox` synchronously dispatches the protected-main publisher and waits for its exact-head check. That trusted workflow checksum-installs released Crabbox v0.79.2, resolves its `/v1/whoami` service principal, and creates sanitized brokered AWS proof under the same token with `umask 022`, trusted `scripts/crabbox-untrusted-bootstrap.sh`, `pnpm build`, `pnpm check`, and the fail-closed PR-derived test plan from the repository's changed-test owner. Every executable changed path must independently resolve to concrete matched test files; broad fallback, partial plans, deleted executable paths, and unmatched/config targets are refused. Only explicit docs and `AGENTS.md`/`CLAUDE.md` instruction surfaces may produce zero tests. The canonical broker command binds the exact PR base, head, bootstrap hash, and plan digest. The publisher requires the PR base to be the merge base of its immutable workflow SHA and proves that each protected-main snapshot is identical to or descended from that workflow SHA, with an unchanged reread around each comparison. Main may advance during the long remote run, but not inside either publisher validation window. It validates its newly created immutable broker run, ordered complete events, exact broker-resolved owner/org correlation between `/v1/whoami` and the run, canonical bootstrap hash, exact command/base/head/plan, active admin actor, and open same-repository PR target before GitHub Actions adds the workflow SHA to the strict summary and publishes the distinct `openclaw/crabbox-gate`; draft rejection remains a merge-time rule. Historical broker phase `released` or `cleanup` can prove the workload only after its identity, result, and ordered events are checked. Before publishing, the same temporary Crabbox home must run `crabbox stop --provider aws --id <exact-lease> --wait` and confirm completion. Pending cleanup is never success; uncertain cleanup preserves the recovery home and exact IDs for a later waiting stop. Only after that success does `.local/gates.env` record provider/run/lease/URL recovery metadata from the trusted check. Retained logs are checked when present but are optional because Crabbox can retain zero log bytes for a successful run. Normal `openclaw/ci-gate` semantics stay unchanged. Native merge may add `--admin` only when the exact Crabbox check is successful from GitHub Actions, its immutable workflow SHA is an ancestor of the final protected-main snapshot, which must also descend from the first merge-validation main read, the actor is still an active organization admin, and the sole unsatisfied required check is a normal CI gate with GitHub-owned workflow `startup_failure` or a recognized hosted, unacquired, zero-step `failure`/`timed_out` job; cancellation, action-required, stale, an assigned runner, job log text, and any failed or executed workflow step never authorize bypass. The proof base stays bound to `REMOTE_GATES_BASE_SHA`; the live PR base may advance only with forward ancestry to the first main read. The flow repeats this verification immediately before the pinned-head merge request. Any newer main returned by that check discards its authority decision, verifies the candidate tree and settles projections, then repeats full authority verification within the shared 900-second/32-round admin limit. Active organization membership is the final live authority read, with no fetch or settlement afterward; GitHub has no expected-base-OID merge precondition, so the Crabbox path compares the landed squash parent with the original admission main snapshot in `.local/merge-crabbox-parent-audit.json` and reports a match or intervening main movement after the completed merge. Normal merge paths do not perform this audit.

An interrupted protected Crabbox preparation resumes with
`scripts/pr prepare-push <PR> --resume-crabbox-run <Actions run ID>` after the
existing exact-token lock recovery, when required. This observes one pinned
publisher attempt; it never refreshes, pushes, or dispatches another proof.
Pending dispatch intent and selected run/controller/attempt stay in `gates.env`
until the trusted exact-head check succeeds. An accepted dispatch without a
recorded run requires explicit run selection; ordinary prepare-push refuses to
redispatch. Legacy pending preparations use the retained review base and fail
if the publisher proof does not match; current main is never substituted.
Pre-change completed stamps additionally require their retained broker run and
lease to match the trusted check. Their missing controller/attempt is pinned from
the selected Actions run, not treated as historical receipt evidence. A retained
base mismatch requires investigation of the original dispatch; resume refuses
without changing the receipt or substituting today's main or the check's base.
