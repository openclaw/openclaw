import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { AsyncContext } from "../shared/async-context.js";
import { AsyncWorkScopeClosedError, type AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { ToolInputError } from "./tool-input-error.js";
import type {
  ToolSearchCatalogEntry,
  ToolSearchCatalogRef,
  ToolSearchToolContext,
} from "./tool-search-types.js";

type Admission = { ready: Deferred; exclusive: boolean; started: boolean };
type CatalogSchedule = {
  queue: Admission[];
  active: number;
  exclusive: boolean;
  closed: AbortController;
};
type ExecutionScope = {
  active: boolean;
  settlement?: Promise<void>;
};

// Refs survive client-tool append and are shared by every cell in an admitted run.
const schedules = new WeakMap<ToolSearchCatalogRef, CatalogSchedule>();
const executionScope = new AsyncContext<ExecutionScope>(Symbol("toolSearchExecution"));

const inFlightExec = new AsyncContext<{ work: AsyncWorkScope; pending?: Deferred }>(
  Symbol.for("openclaw.inFlightExecWork"),
);

export function runWithInFlightExecWork<T>(work: AsyncWorkScope, run: () => T): T {
  return inFlightExec.run({ work }, run);
}

export function runOutsideInFlightExecWork<T>(run: () => T): T {
  return inFlightExec.exit(run);
}

export async function trackInFlightExecWork<T>(run: () => Promise<T>): Promise<T> {
  const work = inFlightExec.getStore()?.work;
  if (!work) {
    return run();
  }
  if (work.isClosing) {
    throw new AsyncWorkScopeClosedError();
  }
  const pending = createDeferredCore();
  void work.track(() => pending.promise);
  try {
    return await inFlightExec.run({ work, pending }, run);
  } finally {
    pending.resolve();
  }
}

/** Observer cancellation must not release a slot still owned by implementation work. */
export function retainToolSearchImplementation<T>(implementation: Promise<T>): Promise<T> {
  const scope = executionScope.getStore();
  if (scope?.active) {
    scope.settlement = Promise.allSettled([scope.settlement, implementation]).then(() => undefined);
    inFlightExec.getStore()?.pending?.resolve(scope.settlement);
  }
  return implementation;
}

function createSchedule(owner: ToolSearchCatalogRef): CatalogSchedule {
  const closed = new AbortController();
  const schedule: CatalogSchedule = {
    queue: [],
    active: 0,
    exclusive: false,
    closed,
  };
  schedules.set(owner, schedule);
  return schedule;
}

/** Catalog teardown owns cancellation without retaining another run listener. */
export function disposeToolSearchSchedule(owner: ToolSearchCatalogRef): void {
  const schedule = schedules.get(owner);
  if (!schedule) {
    return;
  }
  schedules.delete(owner);
  schedule.closed.abort(createAbortError("Tool Search catalog was closed."));
}

function drainSchedule(schedule: CatalogSchedule): void {
  while (!schedule.closed.signal.aborted && !schedule.exclusive) {
    const next = schedule.queue[0];
    if (!next || (next.exclusive && schedule.active > 0)) {
      return;
    }
    schedule.queue.shift();
    next.started = true;
    schedule.active += 1;
    schedule.exclusive = next.exclusive;
    next.ready.resolve();
  }
}

export async function runScheduledToolSearchCall<T>(params: {
  ctx: ToolSearchToolContext;
  entry: ToolSearchCatalogEntry;
  signal?: AbortSignal;
  execute: (entry: ToolSearchCatalogEntry, signal: AbortSignal) => Promise<T>;
}): Promise<T> {
  const owner = params.ctx.catalogRef;
  if (!owner?.current) {
    throw new ToolInputError("Tool Search catalog is unavailable for this run.");
  }
  const schedule = schedules.get(owner) ?? createSchedule(owner);
  const exclusive = params.entry.tool.executionMode === "sequential";
  const admission: Admission = { ready: createDeferredCore(), exclusive, started: false };
  // Admit before schema compilation or hooks can reorder callers. Only the
  // contiguous parallel prefix may pass a queued exclusive invocation.
  schedule.queue.push(admission);
  drainSchedule(schedule);
  const signals = [schedule.closed.signal];
  if (params.ctx.abortSignal) {
    signals.push(params.ctx.abortSignal);
  }
  if (params.signal) {
    signals.push(params.signal);
  }
  const signal = AbortSignal.any(signals);
  const scope: ExecutionScope = { active: false };
  try {
    // Queued cancellation must settle even if a predecessor ignores abort.
    await racePromiseWithAbortSignal(admission.ready.promise, signal);
    signal.throwIfAborted();
    const current = owner.current?.entries.find((entry) => entry.id === params.entry.id);
    if (
      !current ||
      current.tool !== params.entry.tool ||
      (current.tool.executionMode === "sequential") !== exclusive
    ) {
      throw new ToolInputError("Queued tool changed or is no longer available in this run.");
    }
    scope.active = true;
    // Do not race active execution against abort again: accepted results and
    // finalization own release, not an observer that stops waiting early.
    return await executionScope.run(scope, () => params.execute(current, signal));
  } finally {
    const release = () => {
      scope.active = false;
      if (admission.started) {
        schedule.active -= 1;
        if (exclusive) {
          schedule.exclusive = false;
        }
      } else {
        schedule.queue.splice(schedule.queue.indexOf(admission), 1);
      }
      drainSchedule(schedule);
      if (
        schedule.active === 0 &&
        schedule.queue.length === 0 &&
        schedules.get(owner) === schedule
      ) {
        schedules.delete(owner);
      }
    };
    // Return cancellation promptly, but keep FIFO exclusion until the producer
    // settles. A late completion only releases its own catalog generation.
    if (scope.settlement) {
      void scope.settlement.then(release);
    } else {
      release();
    }
  }
}
