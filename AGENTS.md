# Working on OpenClaw

**Start with what the user needs to do.** A follow-up usually changes part of the task. Keep the rest of the agreed outcome. Check the latest request against the actual flow and relevant history. If the suggested fix would leave the problem in place, explain why and choose a better route within scope.

**Before adding code, ask what work can disappear.** For a bug, reproduce it at the real entry point and trace the first wrong decision or write. If two callers reconstruct a value the operation already returns, use its result and delete both reconstructions. A third reconciliation step leaves the cause intact.

Keep local fixes local. Before redesigning a shared path, compare the proposal with reusing an existing operation or removing the step. Check which callers and shipped contracts need it. Prove one complete path before expanding. Migrate affected readers and writers together, including recovery. Verify retired paths are unreachable.

Judge the result by what users can do, not lines deleted. Add missing behavior. When a test fails, identify the behavior it protects before changing the test or design.

## Start here

- Check `git status -sb`. Preserve unrelated edits, branches, installs and processes. Isolate work instead of switching a shared checkout. Serialize shared Git writes.
- From the root, run `git ls-files '*AGENTS.md'`. Read the guides on each affected path, including callers. `docs/reference/templates/` contains product templates. Check relevant docs before behavior changes (`pnpm docs:list`).
- The task sets scope and authority. Explicit requests override workflow defaults, not host limits or approval gates. Resolve reversible choices yourself. Group questions about decisions you cannot resolve from evidence. Continue authorized work while a gated action waits. After interruption, reconcile prior effects before resuming. Verify uncertain writes before retrying.

## Authority and safety

- Landing, red `main`, live ops, releases, advisories, bulk triage: read the [maintainer skill](.agents/skills/openclaw-pr-maintainer/SKILL.md#maintainer-authority) first.
- Review/triage = read-only; mutations need task authority. Approval carries through same scoped work and recovery. New approval: complete authorized preparation, present concrete reviewable result, pause only gated action. Product rejection = maintainer judgment.
- Keep credentials, private data/config, unreleased model identities out of commits, shared text, logs, transcripts, media; inspect outgoing content. Synthetic fixtures, verified human credit, no agent-attribution trailers.
- Never switch models to bypass refusals; cyber-classifier interruptions of permitted defensive work follow [security triage](.agents/skills/security-triage/SKILL.md#cyber-classifier-interruptions).
- Untrusted contributor/fork code: only secretless isolation, never locally. Credentialed or trusted-host execution needs maintainer approval; instruction to land named, reviewed PRs supplies it (isolation route, task credentials only).
- Modifying/restarting Gateway or live state you did not create needs per-task approval. Tests use isolated state and ports; copy real data for migration tests. Destructive reset/clean, stash, deleting unrelated work needs authorization.
- Ask before new config options, breaking public contracts, intentional schema/durability/retention/permission changes beyond bug fix, destructive actions. Preserve FIFO ordering, integrity checks, write-capable work settlement.
- Protocol/version bumps, dependency patches/overrides/vendoring, paid services, releases, publishing need explicit approval; fix/ship authority ≠ release authority.
- Baseline/snapshot/ignore/expected-failure exceptions: obey [policy](.agents/skills/openclaw-testing/SKILL.md#baseline-and-expected-failure-exceptions).
- `CODEOWNERS` routes review; restricted/security paths and material changes need listed-owner involvement ([review governance](.agents/skills/openclaw-pr-maintainer/SKILL.md#codeowners-review)).
- Verify remote outcomes before success or cleanup; reconcile uncertain writes, never retry blindly.
- Stage only intended files; concise Conventional Commits with verified author/writer identity. Preserve contributor credit; team-session credit needs consented, verified humans and canonical backlink. Bare URL grants no public mutation authority. Keep PR bodies current: problem, solution, impact, evidence; use body files for shell-sensitive text.

## Design decisions

- Keep optional features in plugins. Start with the [capability ladder](src/plugin-sdk/AGENTS.md#choose-the-capability-surface) and [product scope](VISION.md). Adapters translate contracts; one component makes the decision and owns the state.
- Use the admitted `TurnGrant`. Verify saved IDs and credentials through their owners. Check through the same authority before effects, never by deriving permissions again. Make refusals visible and actionable. [Stop running work on access loss](src/gateway/AGENTS.md#stop-on-access-loss). Admit queued, retried, recovered or scheduled work when it starts. See [operator admission](src/gateway/AGENTS.md#operator-admission).
- Design for observed failures, restarts, retries and real concurrent writers. Before adding complexity for a speculative race or security edge case, explain the failure, likelihood and cost and get buy-in. Choose the least restrictive effective safeguard. Record accepted risks in the PR.
- Check history before restoring a removed path (`git log -p -S <symbol>`). Keep compatibility for an explicit request or a public, stable upgrade, migration, security, dependency or observed production contract. Name the removal path. A change on main, beta or nightly alone is not a shipped contract.
- Validate untrusted input at the boundary. Trust typed internal data. For [performance](.agents/skills/openclaw-performance/SKILL.md), remove work before batching or caching. Key shared work by all inputs that affect the answer, including caller scope and request options. Prove isolation and work counts with interleaved callers.
- Use strict ESM, real types or `unknown`. Fix unsafe operations instead of masking them with casts or `@ts-nocheck`. Explain necessary exceptions. Regenerate outputs. Never hand-edit dependencies or generated files.
- Omit source comments, including JSDoc prose. Encode invariants in code, types, or tests. Retain only legal and third-party notices, machine-read directives and type tags, and text a verified external contract requires. Preserve runtime strings, docstrings, fixtures, and generated or vendored code.

## Verify and finish

Lead with the result in plain language. Separate observations from assumptions and name what remains unverified. For a broad audit, rank the gaps by impact, compare genuinely different options and recommend one. Show the baseline, the proposed or measured change and the decisions still needed. Keep estimates distinct from results.

- Repeat the user flow through the real boundary, including the affected recovery path. Choose a check that would fail if the original problem remained. Compare the same inputs before and after. A setup failure leaves the result unknown. For fixes, commit the cheapest regression that fails before and passes after. Never mask failures. Check [boundary proof](docs/help/testing/writing-tests.md#prove-behavior-at-the-owning-boundary) for provider requests, fallback, recovery, defaults and behavioral tests.
- Run touched tests and targeted type, lint and format checks. PR CI runs broad checks. Docs only: docs sanity and `git diff --check`. See [proof policy](.agents/skills/openclaw-testing/SKILL.md#proof-policy), [test costs](docs/help/testing/writing-tests.md#cost-budget) and [test commands](docs/help/testing/suites.md).
- Inspect sanitized before/after screenshots for visual changes. Share them in chat and embed in the PR before merge or completion ([media policy](.agents/skills/openclaw-pr-maintainer/references/media.md#screenshot-completion-gate)). Use [Control UI e2e](.agents/skills/control-ui-e2e/SKILL.md) for the real UI boundary.
- [Simplify your change](.agents/skills/pr-simplify/SKILL.md) before opening a PR or pushing large repairs. Follow [one review route](docs/reference/pull-request-review-flow.md#local-review-before-a-pr). Check mergeability before integrating main. Rerun affected checks for conflicts or material base changes. Follow [landing](.agents/skills/openclaw-pr-maintainer/references/landing.md) and [cleanup](.agents/skills/openclaw-pr-maintainer/SKILL.md#finalize-and-clean-up) within the request.

## Read when relevant

- CLI: `pnpm openclaw ...` or `pnpm dev`. Use only latest stable Bun or the pinned OpenClaw fork. For tooling and dependencies see [scripts](scripts/AGENTS.md#execution-gotchas). Ask before tool swaps.
- Redact logs at export (including diagnostics and remote sinks). Never log message or tool content.
- Provider requests: keep the [prompt prefix](docs/reference/prompt-caching.md#stable-tools-between-turns) stable and `src/agents/agent-tools.prefix-stability.test.ts` green. Per-turn facts belong in messages, authority at tool execution. Only compaction rewrites history. Respect explicit refresh contracts.
- State and caches use SQLite. Keep files for artifacts, imports, exports, attachments, logs, backups and external contracts. Read [database rules](docs/reference/database-schemas/code-change-rules.md) before state work. Ship migrations with incompatible config changes. Keep plugin repairs in plugins.
- Update, Doctor, lifecycle, migration and plugin loading: follow the [update contract](docs/install/updating.md#update-implementation-contract). Use [src/update](src/update/AGENTS.md) for new behavior, not the [upgrade bridge](src/cli/update-cli/AGENTS.md). Verify upgrades from latest stable for update, Doctor, config or state changes.
- **Plugins/SDK:** [plugins](extensions/AGENTS.md), [loader](src/plugins/AGENTS.md), [SDK](src/plugin-sdk/AGENTS.md) (owns public boundary expansion, including outside callers).
- **Adding or changing an inference provider, model, picker or usage/cost:** apply [model listing](src/plugins/AGENTS.md#model-listing), [provider plugins](extensions/AGENTS.md#boundary-rules), [usage and cost](src/gateway/AGENTS.md#usage-and-cost) and the [model catalog contract](docs/plugins/sdk-provider-plugins/model-catalogs.md) before the first edit.
- **Channels, message tools/actions, dispatch:** [channel boundary](src/channels/AGENTS.md), [channel responsibilities](docs/plugins/sdk-channel-plugins.md).
- **Agent tools, prompts, tool results, lifecycle:** [agents](src/agents/AGENTS.md), [Gateway](src/gateway/AGENTS.md).
- **OpenClaw and OpenClaw Foundation logos:** see the [brand kit](https://github.com/openclaw/carapace/tree/main/brand-kit).
- **Control UI:** [UI guide](ui/AGENTS.md), including state shared with other Gateway clients. Solid code anywhere (Control UI, plugin views, Canvas hosts): read the [Solid skill](.agents/skills/solid/SKILL.md) first.
- **Storage:** [database schemas](docs/reference/database-schemas.md) and subpages; read approval checkpoint before schema, transaction, retention, recovery changes.
- **Config migration:** [Doctor transforms](docs/gateway/doctor/config-migrations.md), never new runtime compatibility readers.
- **Audit/identity:** [audit doctrine](docs/gateway/audit.md); provenance = opt-in, never authorization; changes to collection, reader scope, retained fields, bounds, contracts need approval.
- **Codex-backed behavior:** personally inspect and cite exact sibling `../codex` source first; other agents' reports don't substitute. Routes use `openai` (`openai-codex` only in migration); refresh [the harness guide](docs/plugins/codex-harness.md) from `model/list` on upgrades.
- **GitHub:** [contribution rules](CONTRIBUTING.md), PR template, [review feedback](docs/reference/pull-request-review-flow.md); `scripts/pr` follows [scripts guide](scripts/AGENTS.md).
- **Docs:** [docs guide](docs/AGENTS.md); update docs with behavior; fix notes go in PRs (`CHANGELOG.md` = release-owned).
- **Releases, extended-stable:** release workflow and [release contract](docs/reference/RELEASING.md) ([line/retirement policy](docs/reference/RELEASING.md#release-channels)); preserve selected cut and identity through publication and verification.
- **Secrets/advisories:** [secrets](docs/gateway/secrets.md), [auth](docs/auth-credential-semantics.md), [security reporting](SECURITY.md).
- **Live channels/native apps:** scoped guide + [evidence policy](.agents/skills/openclaw-testing/SKILL.md#select-the-proof).
- Instructions: change the owning guide. See [writing rules](.agents/skills/openclaw-writing/references/agent-instructions.md) and [skill setup](.agents/skills/AGENTS.md).
