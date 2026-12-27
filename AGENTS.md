# Working on OpenClaw

Start with what the user needs to do. A follow-up changes part of the task; keep the rest of the agreed outcome. If the proposed fix leaves the problem in place, explain why and take a better route within scope.

**Before adding code, ask what work can disappear.** Reproduce the problem at the real entry point. Trace the first wrong decision or operation and fix it at the layer that owns it. Don't compensate for a defect in one layer by adding complexity to another.

Keep local fixes local. Before redesigning a shared path, compare reuse with removing the step entirely. Prove one complete path, then migrate affected readers, writers and recovery together. Remove the old paths and verify nothing still uses them. Judge the result by behavior and work removed, not lines deleted.

## Working together

- Check `git status -sb`. Preserve other edits, installs, branches and processes. Isolate work rather than switching a shared checkout. Serialize Git writes.
- Run `git ls-files '*AGENTS.md'` from the root. Read the guides for affected paths, including callers. `docs/reference/templates/` is product content. Check relevant docs before behavior changes (`pnpm docs:list`).
- The request sets scope. Explicit instructions override workflow defaults, not host limits or required approvals. Follow actionable requests, including “can you,” through to the authorized result. A plan or progress report is a checkpoint, not completion. Resolve reversible choices yourself and keep working on unblocked parts.
- If a skill blocks work or changes scope, link and quote the exact rule. Distinguish what it requires from your interpretation. Check existing authority before asking again. Group remaining questions.
- After two identical tooling failures without new evidence or ten minutes without progress, switch to a supported, authorized alternative or report the blocker. Keep the reviewed commit pinned. Reconcile uncertain writes before retrying, including after a restart. Verify remote outcomes before cleanup.

## Authority and safety

- Reviews, triage and bare URLs are read-only. Approval covers the same work and recovery. Consult [maintainer authority](.agents/skills/openclaw-pr-maintainer/SKILL.md#maintainer-authority) before landing, red main, live operations, releases, advisories or bulk triage. Respect [owner review](.agents/skills/openclaw-pr-maintainer/SKILL.md#codeowners-review).
- Ask before destructive actions, stashing, tool swaps, new config options, breaking contracts, intentional schema, durability, retention or permission changes beyond a fix, version or protocol bumps, dependency patches, overrides, vendoring and paid services. Releases and publication need explicit authority.
- Isolate test state and ports. Copy data for migration tests. Restarting or changing a Gateway or live state you didn't create needs per-task approval. Run untrusted code only in secretless isolation, never locally. Trusted hosts or credentials require maintainer approval; an instruction to land a named, reviewed PR covers isolated execution with task credentials only.
- Keep secrets, private data and unreleased model identities out of shared output, commits and logs. Never log message or tool content. Redact logs at export. Product policy (owner decision): a replay-safe provider safety-classifier refusal, `bio` or `cyber` included, goes to the configured fallback model; see [safety refusal failover](docs/concepts/model-failover.md#safety-refusal-failover). For your own agent work, follow [security triage](.agents/skills/security-triage/SKILL.md#cyber-classifier-interruptions).

## Design

- [Timeouts](CONTRIBUTING.md#configurable-timeouts): make production deadlines user-configurable. A number is a fallback, not a fixed cutoff. Verify the override reaches the operation that can time out.
- One component owns a decision and its state. Validate at the trust boundary. Use the [admitted grant](src/gateway/AGENTS.md#operator-admission) and its owner before effects, not fresh permission checks by callers. [Stop on access loss](src/gateway/AGENTS.md#stop-on-access-loss). Continuations and in-place retries keep the grant. Admit each new queued, retried, recovered or scheduled run when it starts. Make refusals visible and actionable.
- Preserve FIFO order, integrity checks and settlement of writes. For speculative races or security edge cases, get buy-in on the failure, likelihood and complexity cost first. Fencing tokens, nonce-matched settlement and cross-thread handshakes require that approval. Prefer the least restrictive effective safeguard.
- Check history before restoring removed behavior. Aim for zero-breakage upgrades and upgrade continuity: preserve existing installs' effective Gateway behavior across upgrades rather than breaking or surprising running setups. When a change introduces, changes, renames, narrows or removes defaults, routing, lifecycle behavior, schemas or persisted config, session, database or model options, auto-migrate existing config and database state forward (via Doctor, startup or upgrade migration, without breaking unaffected scopes or providers) so upgraded installs keep working intact instead of failing or silently collapsing to a different fallback, and verify persisted-data upgrades and idempotency. Keep compatibility for explicit requests or real public, upgrade, migration, security, dependency or production contracts. Name a removal path. Main, beta and nightly alone don't establish one.
- Use strict ESM, real types or `unknown`. Fix unsafe operations instead of masking them with casts or `@ts-nocheck`. Explain exceptions. Omit source commentary except legal notices, machine directives, type tags or verified external requirements. Preserve runtime strings, docstrings and fixtures. Regenerate outputs; don't hand-edit dependencies or vendored code.

## Proof and delivery

- Testing: before adding or editing a test, read [OpenClaw testing](.agents/skills/openclaw-testing/SKILL.md#what-to-keep) and the [authoring guide](contributing/help/testing/writing-tests.md). Apply the cleanup guidance to the existing cases for the affected behavior. Follow OpenClaw testing for verification. Report results and gaps in the PR. Never mask failures.
- Test fixtures: use the least setup that still exposes the fault. A useful assertion can have an expensive fixture. Prefer an existing helper when it preserves the same behavior. For removals, follow [test audit](.agents/skills/test-audit/SKILL.md).
- Docs only: docs sanity and `git diff --check`.
- For visual changes, inspect sanitized before/after screenshots, share in chat and embed in the PR before completion or merge ([media](.agents/skills/openclaw-pr-maintainer/references/media.md#screenshot-completion-gate)).
- [Simplify](contributing/reference/pull-request-review-flow.md#simplification-before-publication) before a PR or large repair push. Follow [CONTRIBUTING](CONTRIBUTING.md), the PR template and [one review route](contributing/reference/pull-request-review-flow.md). Stage only intended files. Use Conventional Commits and verified human credit, no agent trailers. Team credit requires consent and a backlink. Check mergeability before integrating main; rerun affected checks after changes.
- Lead with the result. Separate evidence, estimates and gaps. For audits, rank problems by impact, compare alternatives against the baseline and recommend one. Name decisions still needed.

## Cross-directory rules

- Agent runtimes and CLI backends: Keep shared behavior consistent wherever supported. Update and test affected implementations. Explain intentional differences in the PR.
- CLI: `pnpm openclaw ...` or `pnpm dev`. Follow [local runtime selection](contributing/reference/test/local.md#openclaw-bun-fork). [Tooling and scripts](scripts/AGENTS.md).
- Keep optional capabilities in plugins. Use the [SDK ladder](src/plugin-sdk/AGENTS.md#choose-the-capability-surface), [plugin boundaries](extensions/AGENTS.md) and [loader](src/plugins/AGENTS.md). Before provider, picker, model or pricing edits read [listing](src/plugins/AGENTS.md#model-listing), [catalogs](docs/plugins/sdk-provider-plugins/model-catalogs.md) and [usage](src/gateway/AGENTS.md#usage-and-cost).
- Dispatch: [channels](src/channels/AGENTS.md), [plugin responsibilities](docs/plugins/sdk-channel-plugins.md). Tools, prompts and lifecycle: [agents](src/agents/AGENTS.md), [Gateway](src/gateway/AGENTS.md). Keep the [prompt prefix](docs/reference/prompt-caching.md#stable-tools-between-turns) stable and `src/agents/agent-tools.prefix-stability.test.ts` green. Defer stable prompt changes to the next session unless explicitly invalidated. Side requests sharing history reuse turn preparation or carry no cache identity. Only compaction rewrites history.
- [Performance](.agents/skills/openclaw-performance/SKILL.md): remove work before caching. Key sharing by caller scope and all request inputs that affect results. Test interleaved callers and work counts.
- State and caches use SQLite, not sidecar stores. Read [database rules](contributing/reference/database-schemas/code-change-rules.md) and [approval checkpoint](docs/reference/database-schemas.md) first. Ship [Doctor migrations](docs/gateway/doctor/config-migrations.md), not legacy runtime readers. [Audit](docs/gateway/audit.md) changes need approval; provenance isn't authority.
- Updates, Doctor, lifecycle, migration, startup data repairs and plugin loading: [update contract](src/update/AGENTS.md#update-implementation-contract). New behavior belongs in `src/update`. Test upgrades from latest stable for update, Doctor, config or state changes.
- Shared client state: [UI](ui/AGENTS.md). Solid anywhere: read [Solid](.agents/skills/solid/SKILL.md) first. Logos: [brand kit](https://github.com/openclaw/carapace/tree/main/brand-kit).
- Codex: personally inspect and cite sibling `../codex` first. Use `openai` (`openai-codex` only for migration). Refresh [harness docs](docs/plugins/codex-harness.md) from `model/list` on upgrades.
- Update [user docs](docs/AGENTS.md#page-size-and-content) when a change affects what users need to know, do, configure, or expect. If the docs are still accurate and sufficient, leave them alone. Otherwise, revise existing guidance and add only what's missing. Keep implementation details out of user docs. Put fix notes in PRs and leave the changelog to [releases](contributing/reference/RELEASING.md).
- Edit [instructions](.agents/skills/openclaw-writing/references/agent-instructions.md) at their owner. [Skill setup](.agents/skills/AGENTS.md).
- [Secrets](docs/gateway/secrets.md), [credentials](docs/auth-credential-semantics.md), [security reporting](SECURITY.md).
