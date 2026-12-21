# Control UI Guide

Make the primary action easy to identify. Check that controls stay reachable without overlap at narrow and wide widths. When several items can fail, give each Retry button an accessible name that identifies its target.

Follow the [source-comment rule](../AGENTS.md#design) in UI code. Give request ownership clear names and test that a stale response cannot replace the selected view.

## Solid

Before Solid work or review, read the [skill](../.agents/skills/solid/SKILL.md), installed `node_modules/solid-js/CHEATSHEET.md`, routed references and, for existing code, [refactor checklist](../.agents/skills/solid/references/refactor-checklist.md).

Use Solid 2 and native primitives throughout, including plugin views. No Lit or Web Awesome. Import pages only in the route's lazy `component` loader. Mount `renderSolid(props)` once. Live `data`, `loaderPending` and `presented` updates preserve local state.

## Labs

Leaving Labs at either default: follow [Labs graduation](../.agents/skills/labs-graduation/SKILL.md).

## State Ownership And Async Results

- Gateway owns shared state and authorization. Use existing stores and contracts. Views own presentation, not session or config decisions.
- Per-reply usage, prompt size and cost come from the Gateway's projected `usage` (canonical counters, `contextUsage`) or the session row; the session row names the current provider. Never rebuild them from transcript rows: a zero-usage notice broke the idle divider and context growth (#227821). `pnpm check:ui-server-owned-ratchet` enforces this.
- Scope requests and caches by connection, agent and session. Check owner and generation before publishing. Background results may update their cache, never foreground selection. Reconcile optimistic edits with the [original target](../src/gateway/AGENTS.md#write-target-and-outcome). Show recovery without undoing newer edits.
- Block only on first paint. Load, refresh and retry each source independently.

## Layout Stability

Reserve late content, use one loading boundary, keep shell geometry fixed and never replace loaded rows with skeletons. Prove zero `layout-shift` with PerformanceObserver on load, navigation and data arrival from other routes at 400, 820 and 1280 px. Use this build, real-scale data and a real isolated Gateway. Models and Usage must also finish in < 200 ms.

## Session Roster Refresh

`src/lib/sessions/session-list-query.ts` reconciles held windows. Apply certified History and Current Work rows without refetching. Skip reads for lifecycle, participant, placement, patch/send/steer, run and title updates only when membership, lineage, pin, owner and archive facts hold and recency never decreases.

- Trees need complete access-scoped `ancestorSessions` plus any `ancestorSessionRefs`. Expand references from the connection cache only at the admitted content revision, without advancing wire baselines. Keep row generations and field receipts. Only explicit null clears from the envelope may supplement certified nested rows.
- Refresh on unknown rows, missing coverage or references, broad/catalog changes, Gateway filters, failed reads or uncertain owner boundaries. Recheck later receipts against overlapping reads' accepted membership. Merge covered facts without trailing reads. Events never add filtered members.
- Sidebar: exclude certified rows below a full recency window only if owned rows also fall below the bounded owner prefix. Ask Gateway about owner overflow into shared pages. Involving-me needs viewer ownership or participant receipts plus explicit visibility. Bounded participants prove neither absence nor unseen membership.
- Keep rows compact and attribution bounded. Enrichment and global/unknown inclusion preserve membership for unchanged kinds. Dashboard needs matching `hasBoard`/`boardFace`. Extend the shared window for gallery pages. Load settings from descriptors on demand.
- Gateway retention owns `childOwnerSessionKeys`. Parent-only events must cover the child window. Unheld ancestors need explicit exclusion or a reference resolved by connection provenance. Reusing cached lineage changes presentation only. Apply admitted descriptors immediately. Keep fresh invalidations and pace one refresh for missing coverage.
- History: only lists set membership. Merge live facts on refresh. Never replay or coalesce packets. Shared provenance retains field clocks, omitted recaps and clears. Require advancing activity clocks. Catch up missing initial membership and refresh person/search filters. Reset provenance and Current Work records on query or connection change.
- `excludeSubagents`: ignore key-proven exclusions only with complete scoped ancestry. Update held parents and certified references. Refresh missing held parents or supplied unheld ancestors. Named unheld parents outside certified coverage may be invisible.
- Current Work: coalesce only adjacent full active snapshots of one identity and generation. Keep first receipt and latest tail. Everything else is a FIFO barrier. Reconcile ancestors together and retain full receipts for pending references.
- Only complete, unfiltered active-only windows below capacity may admit unseen certified active rows. Require real session ID and kind, sampled after list acceptance and retirement/liveness clocks. Exclude Gateway cron runs. Refresh full or truncated windows, conflicting generations, unknown partials, ambiguous settlements and incomplete-window removals.
- Cap controller records at 1,000 after grouping by generation. At capacity, suspend unseen admission until authoritative refresh. Reconciler tracks retirement, liveness and generation authority separately. Only retirement prunes returned rows. Fresh full certification resolves older clocked liveness, not unclocked observations. Before pending replay, clear uncertainty and retirements covered by the list, keeping later retirements.
- `src/lib/sessions/event-refresh-coordinator.ts` owns pending and trailing reads. Sample 4–5 seconds once, never postpone. After automatic refresh wait three times its duration, clamped to 5–15 seconds. Applied rows need no fallback. Activity keeps its 60-second people/pulse fallback.
- Accepted local creates refresh observed membership independently of bootstrap and primary reads. Pace remote creates normally. Gateway filters owner, involvement and search. Preserve bootstrap admission, visibility and queued navigation.
- Manual refresh, filter/agent changes, reconnect and foreground replacement absorb pending work without delay. Recheck visibility and intent after background admission. Hidden pages keep one catch-up.

## Reload Performance

Remove repeated per-message rendering and reconciliation first. Preserve row identity, use components and per-item `createMemo`, and check state before layout. Retry socket workers, scheduling/chunking, batched boot RPC, compile hints or shell replay only with new evidence.

Find hot functions with `--cpu-profile`. Compare several untraced `scripts/bench-control-ui-cold-load.ts` runs with long-task and render-pass probes. Never mix profiled and unprofiled timings.

## i18n Rules

- `scripts/lib/control-ui-i18n-catalog.ts` owns English order and raw hashes. Read `.catalog` without registration. Never import this host code at runtime. Keep `src/i18n/locales/en.ts`, `en-agents.ts` and startup/shared copy eager. Register lazy `en-*.ts` synchronously at each consumer, including pre-load Settings search. Preserve sibling namespaces and empty anchors that stabilize order or aliases.
- Foreign adapters stay lazy. `src/i18n/.i18n/*.tm.jsonl` owns translations. `src/shared/control-ui-locale.ts` owns supported locales, browser preference order and direction for both clients. UI registry owns imports only.
- `publicReader` English lives in `src/shared/public-session-copy.ts`. `scripts/lib/public-session-locales.mts` builds reader dictionaries from shared memory. Source runs and missing keys use English. No separate catalogs or runtime file reads.
- Source PRs: update English, adapters and wiring (`scripts/control-ui-i18n.ts`, `scripts/lib/control-ui-i18n-sync-plan.ts`, `ui/config/control-ui-locales.ts`, `ui/src/i18n/lib/{types,registry}.ts`). Run keyless `pnpm ui:i18n:baseline` and commit raw-copy changes. `pnpm ui:i18n:verify` checks shape, wiring and drift without keys.
- Leave foreign parity to daily `control-ui-locale-refresh`, strict generated checks, or release prep. Never translate manually or merge generated output. Only requested generated fixes may edit memory or locale/fallback metadata. Keep generated files out of source PRs, even for complete translation memory migrations.

## Tests and Exports

- Export a symbol only when another module imports it. `pnpm deadcode:exports` counts a type that an exported signature references as used, so it does not flag file-local types.
- `pnpm check:control-ui-test-selectors` fails absence assertions on `block__element` classes and `data-*` attributes that no production source renders. It skips plain block classes, which may come from props or third-party DOM. When UI is removed, grep its block classes too and delete their absence checks, or point the checks at the replacement. E2E rules: [e2e guide](src/e2e/AGENTS.md).

## CSS / Template Linting

`pnpm lint` enforces [Solid idioms](../.agents/skills/solid/references/idioms.md) on TSX and Solid helpers, not plain domain code. Keep tooling isolated in `tools/solid-lint`. `pnpm lint:ui:styles` checks `ui/src` via `config/stylelint.config.mjs`. Stylelint owns errors, oxfmt formatting.

## Stylesheet Policy

- Stylelint enforces raw `:has()` limits. Apply them manually to nested `&`. Index unkeyed rightmost classes and IDs separately (`.a, .b` or `:where(.a), :where(.b)`). Preserve specificity and forgiving parsing. Selector allowances only shrink.
- Use `src/styles/base.css` tokens. New tabs get pointer cursors, mutations the default arrow. Justify new Stylelint breakpoints in the PR.
- `main.runtime.ts` alone loads `components/kbd.css`. Never reload `styles.css` content from lazy JS. Resolve ties by specificity. Nest only in sections being rewritten. No `@layer` without computed-style parity on every mocked dev route.
- `node --import ./scripts/tsx.mjs scripts/audit-control-ui-dead-css.mts` is advisory. Verify before deletion. Extend dynamic-stem detection, not the allowlist.

## Modal Completion Actions

Place `<openclaw-modal-actions>` after status, errors and content. Put dismiss/secondary first and primary/confirm last, including destructive actions. Keep submits in forms and header/field actions local. Native CSS owns alignment, wrapping and containment. Set spacing only, no mobile width overrides. Set `--openclaw-modal-width` on the host. Fill the shell and respect `--openclaw-modal-height-limit` to keep the footer reachable.

## Gateway Coupling

UI and Gateway ship together. No version branches or older-method fallbacks. Use `isGatewayMethodAdvertised` only for config/plugin gates. Handshake rejects same-origin served skew. `pnpm ui:dev`, custom `gateway.controlUi.root` and cross-origin/settings connections still fail visibly at the first missing method. Earlier rejection needs a separate server change.

## Build Chunking

In `config/control-ui-chunking.ts` keep `/new` and `/chat` shared and exclusive `control-ui-boot-*` groups separate. Exclude chat-only code from New Session. Capture reachable fetched modules at readiness with grouping disabled and templates inert. `entries` lists requested dynamic imports. Follow static dependencies for Gateway-activated preload templates. CSS hints never change insertion order.

After material boot changes run `pnpm ui:boot-manifest:gen`, then `pnpm ui:build` to verify grouping. Never edit `config/control-ui-boot-modules.json` by hand.

## Live Verification

Rebuild `dist/control-ui` with `pnpm ui:build`. Verify the served `/assets/index-*.js` hash changed.

## Visual Proof

- Large redesigns: run the [UI stress test](../.agents/skills/control-ui-e2e/SKILL.md#ui-stress-test).
- Mock/E2E defaults to `communityInvite: false`. For Community use `communityInvite: true`, synthetic content and selected themes. Capture current artwork and persisted dismissal through the real action.
