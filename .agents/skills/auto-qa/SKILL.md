---
name: auto-qa
description: "Run OpenClaw-wide autonomous QA and live/stress campaigns across independent subsystem lanes, with verified fixes and a resumable evidence report."
---

# OpenClaw Auto QA

Run a continuous campaign against current `main`. Treat findings as hypotheses, tests as evidence only for the tested head, and merges as complete only after canonical verification.

## Set the campaign goal

- Default to **100 distinct, independently verified, actually merged root-cause fixes** unless the operator explicitly specifies a different target. Count broken invariants, not pull requests, symptoms, proposed patches, skill updates, or merely passing tests.
- When the operator changes the target during an active campaign, update the existing report, numbered ledger, progress denominator, and live status in place. Preserve every previously verified landing; never reset the investigation or claim that an unfinished target has been reached.
- Exclude security-sensitive, persistent-state, protocol, public-contract, or otherwise review-required work from the accepted count until the appropriate owner explicitly authorizes and verifies its landing.

## Prefer clean refactors over quick fixes

Repair the invariant in its owner, not just the reproducer. Compare callers, callees, siblings, state transitions, and dependency contracts. Consolidate policy and state, propagate prepared facts through existing lifecycles, and remove obsolete branches and helpers. Reject example-specific literals, guards, parallel paths, extra caches, fallback stacks, and shims that preserve the defect. Independent review must assess the design, not just diff size or green tests.

## Start with the moving source

1. Read all of root `AGENTS.md`, then each scoped guide for the lanes under inspection. Read the current skill for a specialized workflow instead of reproducing stale instructions:
   - `$openclaw-repair-sweep` for bug acceptance and duplicate handling.
   - `$openclaw-testing` for actual test and CI selection.
   - `$openclaw-qa-testing` for QA Lab, scenario catalogs, and real provider lanes.
   - `$control-ui-e2e` for browser and Control UI proof.
   - `$crabbox` for remote, Docker, packaged, cross-platform, and live proof.
   - `$openclaw-pr-maintainer` for authorized maintainer-side GitHub actions.
2. Follow the [frozen baseline procedure](references/campaign-evidence.md#audit-lane) for each wave. Only the orchestrator may refresh `origin/main`, with network authorization. Disclose unverified freshness offline. Never pull, rebase, or switch another agent's checkout.
3. Use one fresh worktree per requested implementation task. `codex/` is a manual branch prefix. For managed `sessions_spawn`, pass only a lowercase `worktreeName` slug matching `[a-z0-9][a-z0-9-]{0,63}`; the service adds `openclaw/`.
4. Initialize or resume the requested Markdown report and numbered ledger. Read [campaign evidence](references/campaign-evidence.md) and [ledger states](references/evidence-ledger.md) before accepting findings.

## Keep at least ten lanes active

Keep **at least ten distinct subsystem investigations** active when authorized. Replace finished, failed, or stale workers promptly. Network access and local worker authorization are separate. Record blocked concurrency honestly. Read [lane selection and supervision](references/subsystem-lanes.md) in full before launching or supervising workers, managing load, or recovering remote jobs.

## Prove actual product behavior

Read [references/live-proof-routing.md](references/live-proof-routing.md) in full before executing or accepting provider, rendered UI, QA scenario, packaged install, native app, or soak proof, or invoking a private QA build or remote lease.

- Use isolated campaign state and free localhost ports for dev gateways. Never stop, restart, reconfigure, migrate, or bind the operator's running gateway, app, device, state directory, or default gateway port.
- Classify source trust before execution. Do not execute untrusted contributor scripts, hooks, configuration, tests, or package installation on a local or credential-hydrated machine.
- Use the existing service-account or provider credential only through the approved secret-backed workflow. Never print, log, commit, echo, export into an untrusted worker, or include credentials in test artifacts.

## Turn findings into verified fixes

1. Deduplicate against the current ledger, `origin/main`, current open and merged GitHub work, and sibling root causes. Count one broken invariant once, even when it produces multiple model, platform, route, lifecycle, or UI symptoms.
2. Independently reproduce the actual current-main user path. Map the entry point, canonical owner, callers, callees, sibling implementations, state lifecycle, existing regressions, shipped contracts, and relevant direct upstream source. Identify why the current design fails before proposing a repair.
3. Apply the [refactor criteria](#prefer-clean-refactors-over-quick-fixes) in the isolated worktree across all affected siblings.
4. Preserve shipped public contracts, configuration, plugin SDK compatibility and ownership, gateway protocol, migrations, provider contracts, persistent state, and external dependencies. When a correct root-cause repair would change a sensitive contract or require a product decision, prepare it for operator review; do not disguise that risk as a small autonomous fix.
5. Add authentic regression coverage for the original reproduction, affected siblings, lifecycle cleanup, and unchanged legitimate behavior. Run appropriately scoped proof on the exact candidate head. Follow `$openclaw-testing` host routing: trusted development checks run locally; remote proof needs an environment or source-isolation reason. Use the existing specialized workflow when that capability is required. Inspect actual exit status, nonzero scenario counts, and artifacts.
6. Follow [review and publication](../openclaw-pr-maintainer/SKILL.md#review-and-publish). Have the independent reviewer compare owner boundaries and sibling implementations and flag workarounds that leave the root cause intact.
7. Check existing open PRs, current author counts, and the actual repository automation before publishing. Read both the current labeler and response policy; verify the authenticated author association, repository permission, account type, automation branch prefix, and actual override label. Apply only exemptions proved by that current policy, including eligible owners, maintainers, collaborators, bots or apps, approved automation branches, and explicit overrides. Never infer capacity from a truncated list or assume that one privileged role represents every exemption. Reuse and repair an existing candidate PR for the same cause. When a real cap applies, hold reviewed worktrees and finish or land existing verified work first.
8. Create a focused PR with the repository's actual template, canonical cause, user impact, frozen head, completed proof, and risk. Use only the current repo-native `scripts/pr` review, artifact, prepare, and merge workflow for authorized main landing.
9. Autonomously merge only when the user authorized it **and** the canonical root-cause refactor is individually reproduced, low-risk, independently reviewed, current-main-compatible, and has green required exact-head proof. Evaluate risk by ownership and behavioral impact, not by whether the diff is the smallest possible. Verify the resulting canonical merge SHA before incrementing the ledger. Immediately report each verified landing to the operator with its pull-request URL and one or two concise sentences describing the actual root causes fixed; do not batch, defer, or announce unmerged pull requests as landed.

Hold a merge only for a concrete, nameable reason: an open defect; pending, skipped, stale, conflicting, or failing proof; an uncertain diagnosis; a product, public-contract, or design choice the maintainer has not made yet; or a security or authentication change that needs its listed owner. When the maintainer has already chosen the design (in chat or a recorded decision) and review and exact-head proof are green, land it autonomously; size, persistent state, or refactor breadth alone are not reasons to stop. Never park a ready PR, or write a PR body, that only asks for sign-off. If a review bot asks for approval of a decision the maintainer already made, record that existing decision in the PR body and continue through the native maintainer workflow. Mark genuinely undecided changes **user review required** with the specific question, and keep them outside the accepted-bug count.

## Maintain accurate campaign state

Update the [campaign report](references/campaign-evidence.md) and [candidate states](references/evidence-ledger.md) throughout the run. Count only authorized, low-risk, independently verified merges toward the current target. Improve this skill from real campaign evidence in a separate skill-only worktree and PR; never count that PR.
