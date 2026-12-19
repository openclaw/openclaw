# Async reads and actions

Installed `solid-js/CHEATSHEET.md` and types govern these recipes. Solid 2 design RFCs cover
[async data](https://github.com/solidjs/solid/blob/next/documentation/solid-2.0/05-async-data.md),
[actions](https://github.com/solidjs/solid/blob/next/documentation/solid-2.0/06-actions-optimistic.md),
[stores](https://github.com/solidjs/solid/blob/next/documentation/solid-2.0/04-stores.md),
and [control flow](https://github.com/solidjs/solid/blob/next/documentation/solid-2.0/03-control-flow.md).
Check options against the installed pin; RFCs may be newer.

In [cron presentation](../../../../ui/src/pages/cron/cron-page-presentation.ts), plain TypeScript owns admission, connection/agent scope, generations, mutation order, revision conflicts, and outcomes. Solid owns readiness, keyed presentation, and temporary optimistic values.

Other current examples cover distinct contracts: [Config readiness](../../../../ui/src/pages/config/view.tsx)
observes an admitted schema receipt while retaining the editor;
[WhatsApp Settings](../../../../extensions/whatsapp/browser/settings.tsx) presents
owner commands under a retryable error slot; and the
[input dialog](../../../../ui/src/components/input-dialog.tsx) separates
returned validation text from a rejected callback. Choose the matching contract
rather than adding an action to every asynchronous operation.

## Read a Gateway-owned resource

An async memo returns a promise; its accessor reads the resolved value. There
is no `createAsync`, `.loading`, or `.error` property. Read dependencies before
the first `await`, and put all data-dependent rendering under its `Loading`.

For a domain that already admits reads imperatively, observe its request
receipt instead of sending the same RPC from a memo. Cron's existing refresh
path calls `loadCronJobsPage` and publishes the captured state and completion
promise. A page-lifetime memo consumes that receipt:

```ts
type ReadReceipt = { state: CronState; epoch: number; result: Promise<unknown> };
const [receipt, setReceipt] = createSignal<ReadReceipt | null>(null);

// The existing scope-change owner resolves/replaces this before publishing.
let presentationLifetime = Promise.withResolvers<void>();
function retirePresentation() {
  presentationLifetime.resolve();
  presentationLifetime = Promise.withResolvers<void>();
}
// Scope and connectionEpoch are narrowed memos over the existing owner.
const jobsRead = createMemo(() => {
  const state = scope();
  const epoch = connectionEpoch();
  ownerJobs();
  ownerJobsError();
  const admitted = receipt();
  return admitted?.state === state && admitted.epoch === epoch
    ? admitted.result.then(() => {
        if (!state.cronJobsSnapshotRevision && state.cronJobsError) {
          throw new Error(state.cronJobsError);
        }
        return state.cronJobs;
      })
    : Promise.resolve(state.cronJobs);
});

// In the existing imperative owner refresh path, outside the computation:
const state = currentCronState;
const epoch = gateway.epoch;
const result = runCronTask(loadCronJobsPage);
setReceipt({ state, epoch, result });
```

Capture state, epoch, and receipt before awaiting. Keep initial snapshots promise-shaped. Track scope inside the page-lifetime read memo, not the reverse: a retiring child can hold the scope transition and unrelated route/model updates.

Recreate the optimistic store and saving flag on owner change or reconnect. Otherwise `job-1` on a new Gateway can inherit its predecessor’s guess. The epoch also excludes retired receipts on same-client reconnect.

Owners reject stale cache publication and cancel transport. Memos discard superseded answers without aborting RPCs. Calling a publishing command from a pure memo risks synchronous signal writes and duplicates route, reconnect, or event admission.

[Runtime Config](../../../../ui/src/lib/config/runtime-config-capability.ts)
also retains its admitted `schemaRead` completion. The
[Config view](../../../../ui/src/pages/config/view.tsx) observes that receipt,
keeps an accepted editor mounted during refresh, and retries failed reads
through the same owner.

If the owner instead exposes a pure asynchronous read operation, it can be
called directly: `createMemo(() => owner.readDetails(props.id))`. The owner
still owns the complete request identity and accepted result. Do not replace
an existing route loader or shared cache merely to change the syntax.

```tsx
<Errored
  fallback={(error, reset) => (
    <div role="alert">
      {formatUiError(error())}
      <button
        onClick={() => {
          page.actions.onRefresh();
          reset();
        }}
      >
        {t("common.retry")}
      </button>
    </div>
  )}
>
  <Loading on={scope()} fallback={<JobsLoading />}>
    <JobsTable jobs={jobsRead()} pending={isPending(jobsRead)} />
  </Loading>
</Errored>
```

- `on={scope()}` re-arms fallback on connection/agent/query changes without remounting. Pass the value, not `on={() => scope()}`. Omit `on` to retain content during revalidation.
- Keep chrome outside. Read `jobsRead()` and `isPending` inside the slot, not in aggregate props. Pass a named accessor or read in the child. Give rendered siblings the correct scope dependency so they cannot hold the old scope.
- `isPending` returns false on error. Also read the data so `Errored` sees failures. `latest(jobsRead)` serves resolved rows during revalidation but still suspends before the first answer.
- `latest(scope)` exposes the held destination, not last-good data or mutation authority. Use `on={latest(scope)}` to advance selection/loading early. Default to `scope()` to keep old selection and content together until commit.
- A resolved receipt can still carry an owner error. Preserve its retry. `Errored` catches rejected reads and rendering failures; `reset` recomputes reads but cannot repeat an imperative request. Dispatch owner refresh too.

### Loading during an error retry

In rc.16, `Errored` retains its error fallback while a reset read is pending.
An inner `Loading` therefore cannot replace that fallback with a loading
affordance. When retry must show a spinner or skeleton, put `Loading` outside
`Errored` and re-arm it for that retry. Plugin consent observes its inspection
receipt because every inspection should show loading. Catalog discovery
observes the owner's recorded error clearing, alongside its selection scope:
retry shows placeholders, while a successful same-selection refresh retains
the existing cards and their controls. Its separate pagination button observes
each receipt because the retained cards sit outside that loading boundary.
Before the first result exists, catalog discovery also observes the browse
receipt: an initial request can start after the page has already rendered.

Choose `on` from that presentation contract; observing every receipt would
unnecessarily replace the catalog on an ordinary refresh. Keep the imperative
owner retry and `reset()` together, and test the held retry before resolving
it. Eventual success alone misses the retained-error behavior. An outer
`Errored` remains appropriate when keeping its error visible during retry is
the intended contract.

Keep accepted content outside `Errored` when failure should add an alert instead
of replacing that content. Catalog cards are siblings of the readiness/error slot.
When the owner's accepted result still answers the selected query, that slot reads
`latest(ready)` so a held background request does not also hold live installation
updates or park card-local popovers. New selections consume ordinary readiness and
show the existing loading fallback. Keep selection identity in the plain owner;
do not synchronize a second accepted-selection snapshot in the renderer.

A provider row's failure badge does not replace the catalog error boundary's
Retry action. Keep that actionable error slot unless the row exposes the same
owner retry. Do not suppress a completion error just because a row also reports
failure.

## Mutate with an optimistic presentation

Use a generator action to retain the transition context across async work.
Keep admission and write settlement in the existing owner. Derive an
optimistic store from the owner's readable result; never write optimistic
values into its authoritative snapshot.

An action schedules its transaction drain before resolving its promise; do not
add `flush()` solely because the caller awaits it. The
[update card](../../../../ui/src/components/sidebar-update-card.tsx) awaits its
target check and then revalidates live authority before opening confirmation.
Its test publishes new target props as that check completes, proving the
confirmation reads the fresh target without a forced flush.

```ts
// Construct these inside a memo keyed by scope() and connectionEpoch().
const [jobs, setJobs] = createOptimisticStore(
  () => {
    ownerJobs();
    return state.cronJobs;
  },
  [],
  { key: "id" },
);
const [saving, setSaving] = createOptimistic(false);
// Return them together with state, epoch, and jobsRead from that memo.

const presentMutation = action(function* (
  view: ReturnType<typeof presentation>,
  pending: Promise<unknown>,
  retired: Promise<void>,
  expected: Pick<CronJob, "id" | "enabled">,
) {
  try {
    if (isCurrentPresentation(view)) {
      view.setSaving(true);
      view.setJobs((rows) => {
        const row = rows.find((row) => row.id === expected.id);
        if (row) row.enabled = expected.enabled;
      });
      // The server also chooses schedule/revision facts we cannot predict.
      affects(view.jobsRead);
    }
    // Consume the admitted operation even if its presentation retired.
    yield Promise.race([pending, retired]);
    if (isCurrentPresentation(view)) {
      // The admitted operation already reconciled the Gateway snapshot.
      void refresh(view.jobs);
    }
  } catch (error) {
    if (isCurrentPresentation(view)) {
      view.state.cronError = formatUiError(error);
      publishCronState(view.state);
    }
  }
});

async function toggle(job: CronJob, enabled: boolean) {
  const view = presentation();
  if (!isCurrentPresentation(view) || !canManageCron() || cron.cronBusy) return;
  const current = cron.cronJobs.find((row) => row.id === job.id);
  if (!current) return;
  const pending = runCronTask((state) => toggleCronJob(state, current, enabled));
  const retired = presentationLifetime.promise;
  // Let the owner's publication land before the action joins this tick.
  await Promise.resolve();
  return presentMutation(view, pending, retired, { id: current.id, enabled });
}
```

1. Start the owner command before the action. Capture the presentation and current retirement promise before yielding or scheduling a microtask. Never cache the promise by state/epoch: panel navigation can retire presentation without changing either.
2. Call `retirePresentation()` synchronously before publishing owner, epoch, or panel/route intent changes and resolve the lifetime on teardown. Solid parks cleanup during pending actions: memo `onCleanup` comes too late to release new reads. A microtask gap alone cannot fix this. Never cancel an admitted write or force production `flush()` to release presentation.
3. Race retirement against the admitted operation. `Promise.race` consumes late rejection or resolution; the owner still records the outcome. `isCurrentPresentation(view)` compares plain state and Gateway epoch. Recheck before optimistic writes, publishing errors, or refreshing a possibly disposed source. Refresh the captured accessor, not a scope-following wrapper like `() => presentation().jobsRead()`.

Native or foreign bridge roots without synchronous retirement may keep local busy publication: a pending action read can hold detach/remount or removal. Native Chrome and Board removal route settled rejections through narrow `Errored` slots instead of adding a handshake.

The shortened `toggleCronJob` chain includes owner reconciliation. Synchronous `ownerJobs` keeps the optimistic store from reading async data outside table `Loading`. Pass stable identity and resolve the current plain job at the owner, never a proxy revision. Predict only enabled state, not deletion, save receipts, or next-run time. Preserve edit/remove/run commands, confirmation, and conflict recovery.

The APIs have different jobs:

| API                                             | Purpose                                                                                                                  |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Optimistic store setter                         | Show the expected value temporarily; it does not make its slot pending.                                                  |
| `affects(source)` or `affects(record, "field")` | Mark facts the in-flight work will change but cannot predict. Values remain readable. Use the narrowest truthful target. |
| `createOptimistic(false)`                       | A co-written process flag for saving/disabled controls. It returns to false when the action settles.                     |
| `refresh(source)`                               | Re-run the actual Solid derivation and reconcile with its source.                                                        |

Do not infer saving from `isPending`: a mutation can be busy while an
optimistic slot is readable and not pending. There is no matching
`finally { setSaving(false) }`; the transition retires the optimistic flag on
success or failure.

**`INDEPENDENT_OPTION_SETTLEMENT`:** same-tick actions share a transition even
with independent optimistic signals. CI automation retains its plain `writes`
admission owner and `state.pending[option]` projection so each option re-enables
or rolls back on its own completion. Rejected receipts still go through narrow
`Errored` slots. Prove each intermediate success and rejection while a sibling
request is pending; a correct final combined outcome is not enough.

Read the optimistic flag first so owner busy cannot short-circuit it: `saving() || owner.cronBusy`. Pass it separately: `<CronView {...viewProps()} busy={page.saving() || viewProps().busy} />`. Keep busy and completion readers out of aggregate memos and object props so unrelated route/form fields stay live and feedback cannot hold itself.

Refresh the actual accessor or derived-store root, never `refresh(() => jobsRead())`. Bare refresh is quiet; call `affects` to mark pending. Yield refresh to await reconciliation. Cron’s receipt observer sends no RPC because the owner already reloads. Refreshing a derivation that calls `owner.list()` repeats that read. Never duplicate fetches or add revision/ack machinery to hold an overlay.

`action` returns a promise. Native event dispatch does not await it and
`Errored` does not automatically catch its rejection. Consume the promise:
keep expected failures in the owner's existing visible error contract, and
route unexpected rejections into that same error operation or a split effect's
`error` callback. If a domain models an action result as an async memo, read
that memo under `Errored`. Do not silently discard rejections. Boundary reset
retries a read, not a mutation; an explicit retry-save button must invoke the
save action. Keep the user's draft on failure.

### Local action errors beside retained controls

When a component owns only a local operation's feedback, keep its rejected
promise as the outcome instead of copying the error into a signal. A narrow
`Errored` slot can show the failure without replacing the usable control:

```tsx
const [attempt, setAttempt] = createSignal<{ result: Promise<void> }>();
const outcome = createMemo(() => attempt()?.result.then(() => null), { loadingValue: undefined });
// The event handler records the action promise and consumes its rejection even
// if this component retires before the error slot observes it.

<Show when={!saving()}>
  <Errored fallback={(error) => <p role="alert">{formatUiError(error())}</p>}>{outcome()}</Errored>
</Show>;
```

Here the co-written optimistic flag already presents progress. `loadingValue`
provides the initial value until the first real answer; a synchronous `null`
consumes that initial state too. It does not prevent later reads from holding a
pending transition. The saving condition keeps the error observer unmounted
during each attempt and clears the old failure on retry. Keep controls outside
the slot, preserve the owner's admission and
retirement checks, and consume the action promise in the handler; the memo is
not a substitute for handling an event action's rejection. Chat speech and
skill-review Undo use this pattern. Clear the recorded attempt when its target
changes so a successor cannot inherit the previous operation's failure.

A retained status-only slot may also need `latest(outcome)` under `Errored` to
avoid joining later receipt or target transitions. PR-detail copy alerts use
this alongside the saving gate: the gate resets the rejected boundary on retry,
while `latest` prevents the status observer from holding the live URL and control
publication. The actionable controls stay outside the status slot.

Native validation attributes can derive from that same completion receipt without
moving the input inside the error boundary. Input dialogs retain the owner's
`Promise<string | null>` contract: `null` succeeds, a returned string is expected
validation feedback, and a rejected promise reaches `Errored`. Do not turn those
returned strings into thrown errors merely to use a boundary.

```ts
const [completion, setCompletion] = createSignal<Promise<string | null>>();
const message = createMemo(() => completion() ?? null, { loadingValue: null });
const invalid = createMemo(
  () =>
    completion()?.then(
      (value) => Boolean(value),
      () => true,
    ) ?? false,
  { loadingValue: false },
);
```

A returned validation message or callback rejection marks the retained input
invalid after settlement. Bind `aria-invalid` from `!saving() && invalid()`;
rejections still reach `Errored` rather than becoming validation strings. Inside
the narrow `Errored` slot, show a returned `message()` as ordinary validation
feedback. The initial loading values cover first readiness; the saving checks
avoid reading either derivation while an attempt is pending. Hide only the alert
slot while saving to clear a previous rejected attempt on retry. Keep synchronous
admission separate and consume the action's rejection even after disposal.

When an attempt keys a conditional error observer, use an object receipt such as
`{ result: promise }` as the `Show` condition, then read its promise inside the
initially empty memo under `Errored`. A bare promise used as a `Show`
condition waits for settlement and can retain the previous error through retry.
`Loading on` has a different reset-tracking contract. Keep actionable controls
outside the error observer.

When a boolean owner outcome also drives rendering or admission, let the error
memo observe each promise receipt directly. Deriving its rejection from a
memoized boolean can lose repeated failures to equality (`false` then `false`).
A nonthrowing boolean projection may still drive the result-dependent controls.

If a native attribute needs the rejected-outcome fact itself, an attempt-keyed
`createErrorBoundary` from `@solidjs/signals` can derive just that boolean. Keep
saving, pinned state, and labels outside its computation: a retained error must
not freeze those live values or leave the title behind `aria-label` and disabled.

### Command errors without optimistic state

Some commands already expose their busy state through a shared owner.
They need no presentation action merely to show an error. The browser dashboard
keeps request admission synchronous and projects its existing pending fact for
button state; no predicted value needs an optimistic action. WhatsApp Settings
stores the admitted command's completion promise and reads it under `Errored`:

```tsx
const [attempt, setAttempt] = createSignal<{ result: Promise<void> }>();
const completed = createMemo(() => attempt()?.result.then(() => null) ?? null);

<Loading on={attempt()}>
  <Errored fallback={(error) => <CommandError error={error()} />}>{completed()}</Errored>
</Loading>;
```

Start the owner command in the handler, publish its receipt, and consume rejection even after disposal. Preserve owner cancellation and error precedence. Replacement reads supersede earlier failures; a local error string would need a second generation guard.

Re-arm on retry with controls outside. Unlike the local saving gate above, this `Loading` must always read completion. Guarding it with `!saving()` hides pending work and can retain the old `Errored` fallback. Search test and Workboard delete verify that the alert clears while retry is held.

For dismissible command feedback, key each outcome by its admitted completion
promise. Message text or a shared draft identity can suppress an identical failure
on a later attempt.

The user-action outcome also owns lazy dialog import, registration, and preparation.
A catch that starts after `await showConfirmDialog(...)` or `showInputDialog(...)`
leaves preparation failures unobserved by a void event caller. Keep those awaits
inside the existing outcome owner's error path, and retain its current-scope checks
after they settle; generic confirmation behavior does not need to change.

Independent work needs separate completion slots when its retry lifetimes differ.
Provider review's modal preload must not replace a pending or failed continuation
or status-check completion. Reopening retries preparation; only an explicit command
retry retires that command's feedback.

## Key a projection over an owner snapshot

Use `projectSource`/`projectOwner` for the synchronous owner adapter, then
`createProjection` when a local structured derivation benefits from identity
reconciliation. They solve different problems:

```tsx
const rows = createProjection(
  () => props.jobs.toSorted((a, b) => failureRank(b) - failureRank(a)),
  [],
  { key: "id" },
);

return (
  <For each={rows} keyed={(job) => job.id}>
    {(job) => <JobRow job={job()} />}
  </For>
);
```

`createProjection` returns a store, not an accessor. Returning a fresh list
reconciles by `id`, retaining the row presentation as server objects are
replaced or reordered. Read fields inside JSX/memos; a `For` callback body is
not a tracking scope. Avoid a writable mirror of the owner.

Cron consumes readiness in a separate render slot under `Loading`. The table's
projection only sorts the synchronous optimistic rows:

```tsx
const readJobs = () => {
  latest(jobsRead);
  return null;
};

return (
  <Loading fallback={<JobsLoading />}>
    {readJobs()}
    <JobsTable jobs={jobs} pending={isPending(jobsRead)} />
  </Loading>
);
```

Keep this read outside the row projection and table construction. A failed
first read can recover through `Errored` without leaving the projection's
initialization errored. The table also retains its DOM identity through an
optimistic transition; a readiness `Show` around it can recreate the rows.

## Load code at its existing boundary

Native custom-element bridges create independent Solid roots, so their lazy
reads do not inherit the shell's `Errored` boundary. Protect each lazy region
within the same root with a local `Errored` boundary, or use an explicit
optional fallback when losing that decoration is acceptable. `Loading` handles
pending reads; it does not handle a rejected import. Keep usable controls and
drafts outside the error slot so retry can recover the region in place.

Retain the route's existing component loader. It controls when import begins
and when the router considers the module ready. The
[cron route](../../../../ui/src/pages/cron/route.tsx) directly imports its
[page](../../../../ui/src/pages/cron/cron-page.tsx):

```ts
component: () => import("./cron-page.tsx"),
```

Do not add a second lazy entry merely to preload the same page. Do not import
its implementation from startup. Keep the loader's current retention/error
behavior and the page's loading boundary. Check startup bytes against the base
on the same machine.

Check the emitted graph as well as the source import. The first use of an
action made Solid retain runtime initializers; the generated boot groups
initially put them beside Markdown code, which pulled that entire chunk into
startup even though cron stayed lazy. The chunking owner keeps these small
runtime modules together. Do not fix grouping by importing private package
internals. The measured startup ratchet owns the budget; later pages must not
increase a boot surface beyond its build-variance allowance.

## Reveal sibling regions

Cron's scheduler status and jobs list come from separate owner reads. Put
their sibling readiness boundaries under one `Reveal`. Cron preserves natural
readiness: a held scheduler-status request must not hide a completed jobs list.

```tsx
<Errored fallback={readError}>
  <Reveal order="natural">
    <Loading>
      <SchedulerStatus status={statusRead()} />
    </Loading>
    <Loading fallback={<JobsLoading />}>
      <JobsTable jobs={jobsRead()} />
    </Loading>
  </Reveal>
</Errored>
```

`natural` reveals each ready sibling independently. Use `together` only when
the page's contract requires both; the default `sequential` reveals them in
registration order, and `collapsed` suppresses later sequential fallbacks.
Choose based on the existing page's behavior. Put `Errored` **outside** the
group: an intervening `Errored` or nested `Loading` breaks membership in the
outer `Reveal`. Do not coordinate unrelated slots merely to use the API.

Key the table consumer to its presentation scope with `Show keyed`. `Loading`
retains its children during revalidation; an existing `createProjection` over
a retired optimistic store must not survive a Gateway scope replacement.
The keyed boundary changes only for owner/connection identity, so ordinary
query refreshes retain the rows and their DOM identity.

Keep the table structure and its `aria-busy` in both pending and ready states;
the fallback must preserve that accessible shell. Narrow a shared
props dependency with `createMemo(() => props.reads.scope())` before using it
in `on={latest(scope)}`. `on` tracks dependency changes rather than comparing
the returned scope, so reading a changing aggregate props memo directly can
re-arm the fallback on every list refresh and discard retained rows.

## Proof when adopting a recipe

Prove delayed reads, a failed read with a real retry, replacement connection
or scope, and mutation settlement through the visible page boundary. A held
mutation should show the optimistic enabled value and saving affordance,
retain row identity, and reconcile both success and rejected writes to the
owner. Preserve save/delete confirmation, conflicts, and draft retention.
Use the campaign's narrow local proof budget and PR CI for broad coverage.
Report the refactor checklist counts, production LOC, lazy boundary/startup
comparison, and inspected synthetic before/after screenshots.
