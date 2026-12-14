import { createAbortError, racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { AsyncContext } from "../shared/async-context.js";
import { AsyncWorkScope, AsyncWorkScopeClosedError } from "../shared/async-work-scope.js";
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

const schedules = new WeakMap<ToolSearchCatalogRef, CatalogSchedule>();
const executionScope = new AsyncContext<ExecutionScope>(Symbol("toolSearchExecution"));

const inFlightExec = new AsyncContext<{ work: AsyncWorkScope; pending?: Deferred }>(
  Symbol.for("openclaw.inFlightExecWork"),
);

export function runWithInFlightExecWork<T>(work: AsyncWorkScope, run: () => T): T {
  return inFlightExec.run({ work }, run);
}

/** Resolves once every exec this run accepted (including Code Mode calls still starting) has settled. */
export function waitForInFlightExecWorkIdle(): Promise<void> {
  const work = inFlightExec.getStore()?.work;
  return work
    ? AsyncWorkScope.runWhenAllIdle(
        () => [work],
        () => undefined,
      )
    : Promise.resolve();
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
    if (scope.settlement) {
      void scope.settlement.then(release);
    } else {
      release();
    }
  }
}
