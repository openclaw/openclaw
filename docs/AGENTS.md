# Docs Guide

## Source Ownership

- Author `/clawhub/**` and standalone CLI/publishing docs in [ClawHub](https://github.com/openclaw/clawhub/tree/main/docs). `scripts/docs-sync-publish.mjs` replaces that tree. Keep OpenClaw installation, updates, verification, removal and release trust in `docs/cli/skills.md` and `docs/cli/plugins.md`.
- `pnpm docs:check-links` accepts only declared ClawHub routes, not fragment proof. For fragments run `pnpm docs:check-links:anchors` with `OPENCLAW_DOCS_SYNC_CLAWHUB_REPO` pointing to source.
- Release-doc/changelog edits: follow the `openclaw-changelog-update` skill.

## Local Preview

- Clone `openclaw/docs` beside the checkout as `../openclaw-docs` and run `npm ci` there. Override with `--site-repo <path>` or `OPENCLAW_DOCS_SITE_REPO`. That repo owns rendering and publication. This repo owns content, navigation, redirects and parser.
- After edits run `pnpm docs:dev -- --page <route>` for local English preview. Repeat `--page` as needed. Only `.cache/docs-preview/` changes. Options: `pnpm docs:dev --help`.

## Published Link Rules

- Use extensionless root paths like `[Hooks](/gateway/config-hooks#hooks)` in docs and absolute docs URLs on GitHub.
- Preserve published IDs and named anchors, even with aliases. Pin variable headings with `<a id="stable-section-name" />`. Verify `scripts/lib/docs-markdown.mjs` IDs with `pnpm docs:check-links:anchors`.
- Use fake hosts, paths and [credentials](/reference/secret-placeholder-conventions).

## Docs Content Rules

- Apply the [repository source-comment rule](https://github.com/openclaw/openclaw/blob/main/AGENTS.md#design) to executable docs tooling. Preserve published examples and fence annotations such as `validate=false`.
- Runtime floor changes: update the current requirement in `docs/install/node-compatibility.md` or `docs/install/bun.md`. Do not record earlier floors.
- Alphabetize services/providers in docs, UI and pickers except explicit runtime or discovery order.
- Check whole JSON/JSON5 configs with `pnpm docs:check-config-examples`. Mark partial or legacy examples `validate=false`.
- Generate plugin references and inventory with `pnpm plugins:inventory:gen`. Commit only the `docs/docs_map.md` stub. Publishing and packaging expand `pnpm docs:list --headings`.

## Page Size and Content

- Describe current behavior. When behavior changes, rewrite the sentence that describes it. Fix history belongs in the PR and release notes. `pnpm docs:budget` rejects release-history sections and "Unreleased (main)" entries.
- Put source paths, owners, locks, workers and invariants in the scoped `AGENTS.md` next to the code. User pages say what to do and what to expect. Leave out facts the reader cannot act on or observe.
- Give each topic one canonical page. Link to it instead of restating it.
- List config keys and flags in a table: key, type, default, one line.
- Remove retired features and add a `docs/docs.json` redirect.
- Add sections before `## Related`.
- Keep pages under 3,000 words. `pnpm docs:budget` rejects a new page over the cap and growth of a page grandfathered in `config/docs-word-budget-baseline.txt`. After you shrink one, run `pnpm docs:budget --prune`. `docs/releases/` and generated pages are exempt.

## Internal Docs

Keep durable operator docs private. Use ignored `docs/internal/` for scratch copies and private references, never secret values. Exclude it from public links and `docs/docs.json`. Sync excludes internal docs and instructions but publishes `docs/reference/templates/**`.

## Maturity Scorecard Editing

Use `claw-score`. Edit `taxonomy.yaml` and `qa/maturity-scores.yaml`, never generated pages. Run `pnpm maturity:render` then `pnpm maturity:check`. Keep `qa-evidence.json.scorecard` in Actions unless maintainers request a sanitized projection. Human overrides need a source-state PR with reasons and publishable evidence.

## Docs i18n

Update English here before sync or `scripts/docs-i18n`. Follow `docs/.i18n/README.md` and translation prompts for language, formatting and literals. Only `openclaw/docs` owns generated `docs/<locale>/**` and `docs/.i18n/*.tm.jsonl`.
