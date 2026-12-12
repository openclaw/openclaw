---
name: solid
description: Write, refactor, review, or test Solid 2 UI in OpenClaw (Control UI, plugin views, Canvas hosts), including state ownership, native custom elements, overlays, testing, performance, and lessons learned.
---

# Solid 2 in OpenClaw

The Control UI and plugin views (`extensions/x`, `extensions/workboard`) render with **Solid 2** (`solid-js`, `@solidjs/web`, `@solidjs/signals`, compiled by `@solidjs/vite-plugin`/`@solidjs/compiler`). Use Solid only for new code on these surfaces, not Lit or Web Awesome. The Canvas hosts also use Solid.

Read [ui/AGENTS.md](../../../ui/AGENTS.md) first; its state-ownership rules apply to Solid unchanged. Use the exact installed Solid pins from the owning `package.json`: the runtime is `2.0.5`, the compiler is `2.0.4`, and `@solidjs/vite-plugin` is `3.0.1`. `@solidjs/testing-library` remains `1.0.0-rc.2`. `solid-js` and `@solidjs/*` are exempt from the repository's seven-day release-age gate (Peter, 2026-10-11). Other third-party Solid ecosystem packages remain subject to the gate.

## Rules that keep the UI correct

**Before your first edit**, read the installed `ui/node_modules/solid-js/CHEATSHEET.md`, especially its "What changed from 1.x" list. Use the installed Solid 2 API contract rather than assuming React or Solid 1 semantics. For new code or a Solid audit, then read [idioms](references/idioms.md) and [lessons](references/lessons.md); to refactor or review existing code, also use the [refactor checklist](references/refactor-checklist.md). Check `solid-js/types/client/flow.d.ts` and the installed `@solidjs/signals` / `@solidjs/web` types when choosing an API. Solid 2 has no `createAsync`: asynchronous values are ordinary computations returning promises or async iterables. `createDeferred` explicitly permits stale answers during refetch; use it only when that lag is the intended presentation contract.

1. Keep synchronous domain owners in plain TypeScript. Consume one projection per owner/scope and `useApplication()` for context. Derive rather than copy. Skip guards for states the owner excludes. Subscribe to ordered events directly.
2. Preserve light-DOM `openclaw-*` tags, classes, and one renderer per region. Use the component returned by `defineSolidBridge` in `ui/src/lib/solid-bridge.ts`; specialized native hosts such as Tooltip retain their wrappers. Give each overlay one lifecycle owner.
3. Production rendering controllers and host updates are gone. Follow the [controller-to-Solid recipe](references/idioms.md#replace-rendering-controllers) and [component skeleton](references/components.md#component-skeleton).

## Traps that compile but break

- Native event bindings bind once; dispatch replaceable handlers through stable callbacks. Runtime spreads can update handlers but hide invalid JSX. Check [bindings and types](references/components.md#bindings-and-types).
- Writes publish at microtask flush. Derive instead of forcing `flush()`. `untrack` cannot bypass owned-write guards. Treat [dev diagnostics](references/idioms.md#dev-diagnostics-are-bug-reports) as defects.
- Ref callbacks run unowned. Async memos receive no `AbortSignal`; reads after the first `await` are untracked.
- Use [Solid 2 replacements](references/refactor-checklist.md#smells-and-replacements), not Solid 1 APIs, class strings, or feature-level `createRenderEffect`.

## Enforced wave-zero guard

`pnpm check:control-ui-controllers` runs in lint and changed-file checks for
production Control UI and bundled plugin views. It enforces the rendering and
ownership rules above, including cleanup and component-import constraints.
Per-file shrink-only baselines in `config/control-ui-*-baseline.txt` and
`config/plugin-ui-*-baseline.txt` cannot borrow another file's allowance.
Never raise a baseline to admit debt; prune deleted calls with
`pnpm check:control-ui-controllers --prune` and move allowances only through
verified Git renames. For scanned roots, AST coverage, permitted survivors,
and mutation-state review, read the [refactor checklist](references/refactor-checklist.md).

## Testing

`mountSolid`, `waitForSolid`/`flush`, `renderSolidRef`, and the Solid application-context provider live in `ui/src/test-helpers/`. `.test.tsx` files are discovered. Keep assertions when you replace a harness. Visual changes need inspected, sanitized before/after screenshots. Follow the assigned campaign's compute budget. → [testing](references/testing.md)

## References

Read every applicable reference. Use the cron recipes for async work and performance guidance for lists, derivations, copies, and hot paths.

| Topic                                                    | Read when                                                                                      |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| [idioms](references/idioms.md)                           | choosing a primitive, derivations, props, lifecycle, stores, keys, async, context, diagnostics |
| [async and actions](references/async-and-actions.md)     | Gateway-owned reads, optimistic mutations, keyed projections, lazy code, sibling loading       |
| [refactor checklist](references/refactor-checklist.md)   | refactoring or reviewing existing Solid: measurable smells, replacements, before/after         |
| [components](references/components.md)                   | writing components, native custom-element hosts, JSX bindings, events, refs, styles            |
| [state and ownership](references/state-and-ownership.md) | touching owners, projections, async reads, lifetimes, parking, chat render lifecycle           |
| [overlays](references/overlays.md)                       | menus, popovers, tooltips, dialogs, focus, positioning, the platform floor                     |
| [testing](references/testing.md)                         | unit, browser, E2E, WebKit, parity, retention suites                                           |
| [performance](references/performance.md)                 | startup bundle, lazy loading, render budgets                                                   |
| [plugins](references/plugins.md)                         | building a plugin's Control UI view in Solid                                                   |
| [lessons learned](references/lessons.md)                 | checking failure modes before a new kind of change                                             |
