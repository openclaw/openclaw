# Refactor checklist: idiomatic Solid 2, less code

Before editing, read the installed Solid 2 `solid-js/CHEATSHEET.md`, especially “What changed from 1.x”. Production Control UI no longer has rendering controllers or host updates. Audit each remaining imperative integration against its external resource and lifecycle.

## Measure

`pnpm check:control-ui-controllers` is the enforced native-AST census for
production `ui/src` and the bundled Workboard, Memory Core, Nostr, WhatsApp,
ClawRouter, and X view directories. Tests and test helpers are excluded.
Unlike the quick grep below, it counts generic calls,
optional calls, computed literal method names, and named import aliases. It
enforces zero feature-code render effects, zero direct TSX listeners, and zero
DOM queries outside the explicit foreign-DOM owners in the guard, and option-free
literal-only memos. Per-file baselines cover effects, untrack, listeners, DOM
queries, flush, and both owner APIs; Solid owner/flush calls resolve actual imports
including aliases and namespaces, excluding shadowed locals and domain methods.
These baselines prevent counts from rising or moving into unrelated files. After
removing calls, run `pnpm check:control-ui-controllers --prune` and commit the
shrunk baselines with the source change. Moving an allowance requires a verified
Git rename. Staged lint checks the index; CI and `--base <ref>` compare allowances
against the merge base. Do not raise allowances.
An existing allowance records the current count, not a permanent exception:
verify its actual ownership and lifecycle against the categories below.

The same guard bans hand-written Solid `createComponent` outside the named
context adapter and bans JSX `classList` (native DOM `element.classList` is valid).
It also ratchets `onCleanup` in TSX and the app/components/pages/plugins view
modules, excluding `lib/reactive/**` and inline computation callbacks. Effect
apply callbacks return teardown rather than registering cleanup. The
`manualImport` baseline counts imports stored in bindings/assignments, passed
directly to consumers, or chained with `.then` in those view modules. It excludes
`lazy` callbacks, route modules, destructured non-JSX utility reads, and type imports.
It is a syntactic census, not interprocedural data flow: review helper-based
loaders and whether a stored import is component code before replacing it.

Run from the repository root; scope paths to your area:

```sh
area=ui/src/pages/sessions   # your scope
prod() { git grep -nE "$1" -- "$area" ':!*.test.*' ':!**/test-helpers/**' ':!**/e2e/**'; }
prod 'hostConnected|hostDisconnected|requestUpdate\(|class [A-Za-z]+Controller' | wc -l
prod 'createEffect\(' | wc -l
prod 'createRenderEffect\(' | wc -l
prod 'untrack\(' | wc -l
prod 'addEventListener\(' | wc -l
prod 'querySelector(All)?\(' | wc -l
prod 'class=\{`|filter\(Boolean\)\.join\(" "\)' | wc -l
prod '[^a-zA-Z_.]flush\(\)' | wc -l
prod 'runWithOwner\(|getOwner\(' | wc -l
```

## Smells and replacements

| Smell                                                                                                        | Replace with                                                                                                                                                          | Keep only when                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rendering controller (`hostConnected`, `requestUpdate`, `class …Controller` owned by a view)                 | `createThing(deps)` per the [controller recipe](idioms.md#replace-rendering-controllers): signals, memos, `createStore`, setup and returned teardown with `onSettled` | It is a plain TypeScript domain owner with synchronous non-UI state and no host/update semantics. Name it as an owner, not a controller.                                                                                             |
| An effect that only copies another reactive value into a signal or store                                     | `createMemo`, or a writable derivation `createSignal(() => source())` with a stated reset policy                                                                      | Never for a copy. `untrack` and `ownedWrite: true` do not give the copied value separate ownership.                                                                                                                                  |
| A conversion that raises the `createEffect` count                                                            | Setup/teardown in the owning function, derived values in memos, event updates in handlers                                                                             | The effect synchronizes with a real external system (DOM measurement, imperative widget, transport). Comment why.                                                                                                                    |
| `createRenderEffect` in feature code                                                                         | `createEffect(compute, apply)`                                                                                                                                        | Never outside `ui/src/lib/reactive/`.                                                                                                                                                                                                |
| `untrack` silencing a warning or freezing props                                                              | Model the dependency: read in JSX, a memo, or the effect compute phase                                                                                                | An intentional initial reactive-prop snapshot named `initialX`, or internal use in `ui/src/lib/reactive/` primitives, including repeated projection reads. Effect apply, handlers, and `onSettled` already run untracked.            |
| Direct `addEventListener` in a Solid component                                                               | A JSX handler (`onClick={(e) => props.onX(e)}`), or `lib/reactive/listener.ts` returning teardown from `onSettled` / effect apply                                     | Never in TSX. Plain owners may keep paired platform listeners (AbortSignal, IDB, Worker, WebSocket, RTC, MediaStream). Non-DOM platform listeners whose lifetime is the document, such as service-worker listeners, need no removal. |
| `querySelector` to find your own DOM                                                                         | A `ref` callback or a two-phase ref directive factory                                                                                                                 | Querying a deliberate island (xterm, noVNC, PDF, canvas, markdown reconciler) owned by that island's code.                                                                                                                           |
| Class strings: template literals, `.filter(Boolean).join(" ")`, string concatenation                         | `class={["base", props.class, { active: active() }]}`                                                                                                                 | Never.                                                                                                                                                                                                                               |
| A memo whose callback only returns a literal                                                                 | The literal or a plain accessor                                                                                                                                       | Property/equality boundaries, async reads, and explicit memo options are outside this narrow ban.                                                                                                                                    |
| `flush()` in production code                                                                                 | Derive the value instead of write-then-read; let microtask batching run                                                                                               | An imperative integration that must observe committed DOM synchronously. Name the integration and keep it at the owner.                                                                                                              |
| `runWithOwner`/`getOwner` capturing owners for nested mounts                                                 | Create primitives in the component or factory body                                                                                                                    | Native/plugin adapters mounting Solid content, shared reactive primitives, or retained roots that preserve their owner's lifetime.                                                                                                   |
| Manual `subscribe`/notify loops in a view                                                                    | `projectOwner`/`projectSource` from `lib/reactive/projection.ts`                                                                                                      | Event APIs whose ordering, replay, or completion contract a latest-value read would lose. Those stay direct subscriptions.                                                                                                           |
| `For each={Array.from({ length: n })}` or index-only maps                                                    | `<Repeat count={n}>` (plain numeric index, no diffing)                                                                                                                | Real entities need keys: use `For keyed={(x) => x.id}`.                                                                                                                                                                              |
| A `useX()` context wrapper that throws on a missing provider                                                 | `createContext<T>()` without a default (throws `ContextNotFoundError` itself), read with `useContext`                                                                 | The wrapper adds real behavior beyond the throw.                                                                                                                                                                                     |
| `Provider` components, `mergeProps`, `splitProps`, `onMount`, `createResource`, `Index`, `classList`, `use:` | `<Context value>`, `merge`, `omit`, `onSettled`, async computation + `<Loading>`, `For keyed={false}`, `class` arrays/objects, `ref={factory()}`                      | Never: these are Solid 1 and either fail to compile or silently no-op.                                                                                                                                                               |
| Loading flags in local signals around an async read                                                          | An async `createMemo`/`createProjection` under `<Loading>`; `isPending(() => x())` for in-flight changes                                                              | The flag is an owner's mutation state (saving/admitted/uncertain), which stays at the owner.                                                                                                                                         |
| Hand-rolled keyed merge of server lists into local state                                                     | `createProjection(async () => owner.list(), [], { key: "id" })`, or `reconcile(rows, "id")` inside a store draft                                                      | The list is an owner snapshot; consume it through a projection instead.                                                                                                                                                              |

Check seed completeness, derived-store refresh targets, value-based `Loading` resets, and teardown writes against the [rc.16 notes](lessons.md#rc16-upgrade).

External acknowledgments are not reactive copies. `BoardMcpAppContent` in `components/board/board-mcp-app-content.tsx` keeps the MCP app until `teardown()` settles, clearing it only for the current retirement generation. A memo of `props.appView` would remove it too soon.

Current examples to inspect with their callers:

- `lib/reactive/shadow-styles.ts` applies reactive styles to an external shadow
  root and returns the binding's disposal from the effect.
- `lib/reactive/projection.ts` samples the synchronous owner with `untrack` and
  owns the shared subscription; `getOwner` ties its disposal to its creator.
- `components/solid/menu.tsx` registers embedded controls from an owned ref
  factory; the returned unowned ref only captures the node.
- `components/solid/tooltip.tsx` forwards native completion events with `listen`
  and releases them from its explicit runtime `dispose()`.
- `pages/cron/cron-page-presentation.ts` observes admitted request receipts and
  presents mutations without transferring admission to Solid.

These explain the named integration, not an allowance to copy the pattern into
an unrelated view. Use the shared primitive when it already owns the work.

## Order of work

For the Solid 2 pass, use the [async and action recipes](async-and-actions.md)
and report before/after counts for touched production files in the PR.
Count the old pattern and its replacement separately; name justified survivors.

| Item             | Audit                                                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Native handlers  | Conditional/prop handler expressions bound once versus stable callbacks that read current state.                             |
| Lifecycle        | Component-level `onCleanup` versus paired `onSettled` setup/teardown; retain computation cleanup.                            |
| Async reads      | Presentation loading/error/data flags versus owner-backed async reads under `Loading`/`Errored`; keep owner admission facts. |
| Mutations        | Manual saving/rollback state versus `action`, optimistic values, affected facts, and reconciliation; retain owner authority. |
| Code splitting   | Manual component import/signal loaders versus `lazy`; preserve original import timing.                                       |
| Structured state | Immutable array/object signal updates versus store drafts or keyed projections; no writable owner mirror.                    |
| JSX              | Hand-written `createComponent` in `.ts` versus JSX in `.tsx`.                                                                |
| Context          | Wrappers that only rethrow missing providers versus default-less context.                                                    |
| Sibling loading  | Independent asynchronous siblings versus an intentional `Reveal` group.                                                      |
| Owner APIs       | `createRoot`/`runWithOwner`/`getOwner` outside foreign-DOM mounts and reactive primitives.                                   |

Verify one owner request, visible errors, non-authoritative optimistic proxies, and `refresh` on the actual derivation. Consume rejected action promises explicitly: `Errored` misses ignored handler promises. Trace saving from co-written `createOptimistic(false)` to the control. Neither nearby AST matches nor `isPending` prove mutation state: readable optimistic values can have pending writes. Preserve authoritative owner facts.

1. Read the module, its owner, its callers, and its tests. Name the contract each
   piece serves before deleting anything.
2. Convert the state model first (controller → `createThing`, copies → memos),
   then lifecycle, then events and refs, then markup cleanups like class arrays.
3. Delete the old class, adapter wiring, and test-only exports in the same PR.
   Tests assert public behavior and cleanup, not internals.
4. Measure again. Effects only survive for genuine
   external synchronization that no shared primitive covers; a comment alone is
   not an exception. Use the shared measurement, observer, timer, media, storage,
   title, and focus/scroll primitives instead of adding effects at call sites.

## Before and after

A view controller with manual updates:

```ts
// Before: a rendering controller owned by one view.
class FilterController {
  query = "";
  constructor(private host: { requestUpdate(): void }) {}
  hostConnected() {
    window.addEventListener("keydown", this.onKey);
  }
  hostDisconnected() {
    window.removeEventListener("keydown", this.onKey);
  }
  setQuery(value: string) {
    this.query = value;
    this.host.requestUpdate();
  }
  private onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") this.setQuery("");
  };
}
```

```ts
// After: signals drive updates; setup and teardown live together.
function createFilter() {
  const [query, setQuery] = createSignal("");
  onSettled(() =>
    listen(window, "keydown", (event) => {
      if (event instanceof KeyboardEvent && event.key === "Escape") setQuery("");
    }),
  );
  return { query, setQuery };
}
```

A copied value becomes a derivation, and a hand-built class string becomes the
array form:

```tsx
// Before
const [label, setLabel] = createSignal("");
createEffect(
  () => props.count,
  (count) => setLabel(t("items", { count })),
);
return <span class={`badge ${props.muted ? "badge--muted" : ""}`}>{label()}</span>;

// After
const label = () => t("items", { count: props.count });
return <span class={["badge", { "badge--muted": props.muted }]}>{label()}</span>;
```
