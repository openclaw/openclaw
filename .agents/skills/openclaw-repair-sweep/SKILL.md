---
name: openclaw-repair-sweep
description: "Run scoped OpenClaw issue/PR repair campaigns: coordinate workers, prove root causes, and land or close verified work under the requested authority."
---

# OpenClaw Repair Sweep

Follow root `AGENTS.md` for safety and `$openclaw-pr-maintainer` for item review, writes and landing.

## Scope and authority

- Explicit refs imply a bounded ref campaign. Otherwise discovery defaults to
  five qualified items (maximum twenty per batch); a whole-queue request means
  continuing through that queue. Do not pad low-confidence findings.
- Honor requested workers and focus. Ref/discovery campaigns normally use up to
  eight item owners; a queue campaign can assign up to sixty-four, but actual
  active proof workers must fit host/remote capacity. Start small and scale on
  observed resource health; assigned is not the same as running.
- An explicit autonomous fix-and-land/sweep invocation covers scoped investigation,
  repairs, commits, pushes, PRs, verified landings and proven closures. Review,
  triage, or list wording stays read-only; fix-only stops before publication.
  Never infer release, schema/config/protocol, credential, security, or product
  approval from campaign authority.

Use `$gitcrawl` for archive discovery and `$crabbox` for remote environment
or untrusted-source isolation. Author-history research is
conditional on a concrete question, not a campaign prerequisite.

## Coordinate ownership

Give each root cause one owner, checkout, frozen SHA, authorized actions and stopping condition. Group duplicate symptoms under the canonical repair.

Use isolated issue/PR worktrees and preserve unrelated files. Serialize shared
fetch/ref/branch/worktree operations, PR preparation, and merges in short slots;
never hold the slot across coding, tests, or a remote wait. Each remote lease has
one owner and one active command. Pause only campaign-owned work under resource
pressure, and preserve patches, claims, proof, and checkpoints before replacement.
The lead may take over stalled work safely; it is not an orchestration-only role.

Read root and scoped guides before acting. Each verdict-bearing worker inspects
its relevant dependency contracts directly, including the root's personal Codex
source requirement. The lead verifies consequential results, not just summaries.
Independently challenge nontrivial repairs and closure evidence.

## Investigate and repair

Search existing work before creating another fix: current body/comments, related
archive results, live state when it matters, and current source/history. Follow the
[triage workflow](../openclaw-pr-maintainer/references/triage.md) for live reads.

Follow [item outcomes](../openclaw-pr-maintainer/SKILL.md#establish-the-outcome) by preference: prove a current-main fix, finish a useful editable PR, publish a credited replacement only if editing is unsafe, or write a new fix if none exists. Require a current defect, known owner, bounded impact, dependency evidence and feasible proof. Record blockers instead of counting gated work as fixed. Get required approvals for dependencies, config, public contracts, security, persistence and product decisions before acting.

Never hardcode the example, add speculative fallbacks or require a second refactor PR. An independently authorized simplification does not close the bug. Keep credit and release context in the PR, not `CHANGELOG.md`.

## Proof and landing

Use `$openclaw-testing`. Remote compute needs an environment or isolation reason. Never run untrusted tooling locally or with credentials. Mocks, skips, old heads and unfinished soaks do not meet live requirements.

Follow [review and publication](../openclaw-pr-maintainer/SKILL.md#review-and-publish). One independent review of the completed repair suffices for the campaign. Use native landing with current required CI and reviews. Reconcile timeouts before retrying. Count only verified remote merges with confirmed ancestry. Clean up only owned temporary state.

For broad campaigns, a shared-main failure may justify one separately scoped
repair worker. Check for an existing fix first. Do not duplicate that repair in
every PR or silently expand a bounded ref request to unrelated CI work.

## Closure and reporting

Before closing, prove the reporter's primary outcome and affected surfaces are
fixed, not merely mitigated or diagnosed. Check fix ancestry and containing tags
when version claims matter; dates do not prove inclusion. Seek independent
challenge for uncertain or consequential closure evidence. Disagreement, a still
broken surface, or an owner hold means leave open. Product rejection is a
maintainer decision, never an automatic cleanup conclusion.

Recheck live state before mutation and explain the fixed behavior, canonical
commit/PR, known containing version, and useful proof. If a closure is challenged,
pause the affected closure work and correct the evidence before resuming. Limit closure duty
to three concurrent workers. Apply the [bulk close/reopen rules](../openclaw-pr-maintainer/SKILL.md#maintainer-authority).

Keep a resumable ledger of owner, source/head, outcome, proof/CI state, PR/merge,
credit, blockers, and cleanup. Count verified outcomes, not planned or launched
work. Report meaningful progress and each verified landing with links; summarize
final behavior, proof, remaining limitations, and checkout state in natural prose.
