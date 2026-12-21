import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { runWithAsyncStore } from "./async-store.js";
import { createDeferredCore } from "./deferred.js";
import { runInDetachedAsyncContext } from "./detached-async-context.js";
import { resolveGlobalSingleton } from "./global-singleton.js";

const MAX_WRITERS_PER_TURN = 4;
const WRITER_TURN_BUDGET_MS = 4;
const POOLED_DRAIN_GRACE_MS = 100;

type StoreWriterTask = {
  batchOwner?: object;
  sharedKeys?: ReadonlySet<string>;
  keys?: ReadonlySet<string>;
  alternatives?: readonly string[];
  waitingKeys?: readonly string[];
  waitingSharedKeys?: readonly string[];
  order: number;
  drainingResources?: readonly number[];
  drainRechecked?: boolean;
  exclusiveUntil?: Promise<void>;
  fn: (selected?: string) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

export type StoreWriterQueue = {
  pending: StoreWriterTask[];
  lastOrder?: number;
  drainPromise: Promise<void> | null;
  drainWaiters?: Set<() => void>;
  wake?: () => void;
};

type StoreWriterQueues = Map<string, StoreWriterQueue>;

export async function waitForStoreWriterDrain(
  queue: StoreWriterQueue,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const drained = createDeferredCore();
  const waiters = (queue.drainWaiters ??= new Set());
  waiters.add(drained.resolve);
  try {
    await raceWithTimeout(drained.promise, timeoutMs, () => undefined, {
      ref: false,
      signal,
      onAbort: (aborted) => {
        throw aborted.reason;
      },
    });
  } finally {
    waiters.delete(drained.resolve);
  }
}

export type StoreWriterTiming = { startedAt?: number; finishedAt?: number; reentrant?: boolean };

type ActiveStoreWriter = {
  active: boolean;
  parent: ActiveStoreWriter | undefined;
  queues: StoreWriterQueues;
  storePath: string;
  keys?: ReadonlySet<string>;
  sharedKeys?: ReadonlySet<string>;
};

const activeStoreWriters = resolveGlobalSingleton(
  Symbol.for("openclaw.activeStoreWriters"),
  () => new AsyncLocalStorage<ActiveStoreWriter>(),
);

export function runOutsideStoreWriterContext<T>(run: () => T): T {
  return activeStoreWriters.exit(run);
}

const writerTurn = resolveGlobalSingleton(
  Symbol.for("openclaw.storeWriterTurn"),
  (): {
    started: number;
    startedAt: number;
    reset: Promise<void> | undefined;
    wait: Promise<void> | undefined;
  } => ({
    started: 0,
    startedAt: 0,
    reset: undefined,
    wait: undefined,
  }),
);

function claimStoreWriterTurn(immediate: boolean): Promise<void> | undefined {
  const now = performance.now();
  if (!writerTurn.reset) {
    writerTurn.started = 0;
    writerTurn.startedAt = now;
    writerTurn.reset = nextTurn().then(() => {
      writerTurn.reset = undefined;
    });
  }
  if (
    !immediate &&
    (writerTurn.wait ||
      writerTurn.started >= MAX_WRITERS_PER_TURN ||
      now - writerTurn.startedAt >= WRITER_TURN_BUDGET_MS)
  ) {
    return (writerTurn.wait ??= nextTurn().then(() => {
      writerTurn.wait = undefined;
    }));
  }
  writerTurn.started++;
  return undefined;
}

export function isActiveStoreWriter(
  queues: StoreWriterQueues,
  storePath: string,
  keys?: ReadonlySet<string>,
  sharedKeys?: ReadonlySet<string>,
): boolean {
  if (!queues.has(storePath)) {
    return false;
  }
  let active = activeStoreWriters.getStore();
  while (active) {
    if (active.active && active.queues === queues && active.storePath === storePath) {
      const heldKeys = active.keys;
      if (
        heldKeys &&
        (!keys ||
          [...keys].some((key) => !heldKeys.has(key)) ||
          [...(sharedKeys ?? [])].some(
            (key) => !heldKeys.has(key) && !active?.sharedKeys?.has(key),
          ))
      ) {
        throw new Error("Cannot expand an active store writer's keys");
      }
      return true;
    }
    active = active.parent;
  }
  return false;
}

export function assertStoreWriterReleased(queues: StoreWriterQueues, operation: string): void {
  let writer = activeStoreWriters.getStore();
  while (writer) {
    if (writer.active && writer.queues === queues) {
      throw new Error(`Cannot ${operation} while holding a store writer`);
    }
    writer = writer.parent;
  }
}

async function runActiveStoreWriter<T>(
  queues: StoreWriterQueues,
  storePath: string,
  fn: () => Promise<T>,
  timing?: StoreWriterTiming,
  keys?: ReadonlySet<string>,
  sharedKeys?: ReadonlySet<string>,
): Promise<T> {
  const writer = {
    active: true,
    parent: activeStoreWriters.getStore(),
    queues,
    storePath,
    keys,
    sharedKeys,
  };
  if (timing) {
    timing.reentrant = false;
    timing.startedAt = performance.now();
  }
  try {
    return await runWithAsyncStore(activeStoreWriters, writer, fn);
  } finally {
    if (timing) {
      timing.finishedAt = performance.now();
    }
    writer.active = false;
  }
}

async function drainStoreWriterQueue(queues: StoreWriterQueues, storePath: string): Promise<void> {
  const queue = queues.get(storePath);
  if (!queue || queue.drainPromise) {
    return;
  }
  const drain = createDeferredCore();
  queue.drainPromise = drain.promise;
  const heldKeys = new Set<string>();
  const heldShared = new Map<string, number>();
  const active = new Set<number>();
  const resources = new Set<number>();
  let changed = createDeferredCore();
  queue.wake = () => changed.resolve();
  let first = true;
  let drainDeadline: number | undefined;
  try {
    while (queue.pending.length > 0 || active.size > 0) {
      const blocked = new Set<string>();
      const blockedShared = new Set<string>();
      const exclusiveConflict = (key: string) =>
        heldKeys.has(key) || blocked.has(key) || heldShared.has(key) || blockedShared.has(key);
      const sharedConflict = (key: string) => heldKeys.has(key) || blocked.has(key);
      let stalledDrain = false;
      let task: StoreWriterTask | undefined;
      let selected: string | undefined;
      for (const pending of queue.pending) {
        const keys = pending.keys;
        if (!keys || pending.exclusiveUntil) {
          if (active.size === 0 && blocked.size === 0 && blockedShared.size === 0) {
            task = pending;
            break;
          }
        } else if (
          ![...keys].some(exclusiveConflict) &&
          !pending.waitingKeys?.some(exclusiveConflict) &&
          (!pending.sharedKeys || ![...pending.sharedKeys].some(sharedConflict))
        ) {
          selected = pending.alternatives?.find((key) => !exclusiveConflict(key));
          if (!pending.alternatives || selected !== undefined) {
            task = pending;
            break;
          }
        }
        if (pending.waitingKeys?.length) {
          const earlier = Array.from(active).some((order) => order < pending.order);
          if (!earlier) {
            pending.drainingResources ??= [...resources];
          }
          if (earlier || pending.drainingResources?.some((order) => resources.has(order))) {
            for (const key of pending.waitingKeys) {
              blocked.add(key);
            }
            for (const key of pending.waitingSharedKeys ?? []) {
              blockedShared.add(key);
            }
            continue;
          }
          stalledDrain ||= !pending.drainRechecked && resources.size > 0;
        }
        if (!keys || pending.exclusiveUntil) {
          break;
        }
        for (const key of pending.waitingKeys ?? []) {
          blocked.add(key);
        }
        for (const key of keys) {
          blocked.add(key);
        }
        for (const key of pending.sharedKeys ?? []) {
          blockedShared.add(key);
        }
      }
      if (!task) {
        if (stalledDrain && queue.pending.length > 1) {
          drainDeadline ??= performance.now() + POOLED_DRAIN_GRACE_MS;
          const remaining = drainDeadline - performance.now();
          if (remaining <= 0) {
            for (const pending of queue.pending) {
              if (
                pending.drainingResources &&
                !pending.drainRechecked &&
                !pending.drainingResources.some((order) => resources.has(order))
              ) {
                pending.drainRechecked = true;
                pending.drainingResources = [...resources];
              }
            }
            drainDeadline = undefined;
            continue;
          }
          await raceWithTimeout(changed.promise, remaining, () => undefined);
        } else {
          drainDeadline = undefined;
          await changed.promise;
        }
        changed = createDeferredCore();
        continue;
      }
      drainDeadline = undefined;
      let wait: Promise<void> | undefined;
      while ((wait = claimStoreWriterTurn(first))) {
        await wait;
      }
      first = false;
      const index = queue.pending.indexOf(task);
      if (index < 0) {
        continue;
      }
      queue.pending.splice(index, 1);
      if (!task.keys) {
        await task.fn().then(task.resolve, task.reject);
        continue;
      }
      const keys = selected === undefined ? task.keys : new Set([...task.keys, selected]);
      for (const key of keys) {
        heldKeys.add(key);
      }
      const shared = task.sharedKeys;
      for (const key of shared ?? []) {
        heldShared.set(key, (heldShared.get(key) ?? 0) + 1);
      }
      const sequence = task.order;
      active.add(sequence);
      if (selected !== undefined) {
        resources.add(sequence);
      }
      const finish = () => {
        for (const key of keys) {
          heldKeys.delete(key);
        }
        for (const key of shared ?? []) {
          const count = heldShared.get(key)! - 1;
          if (count) {
            heldShared.set(key, count);
          } else {
            heldShared.delete(key);
          }
        }
        active.delete(sequence);
        resources.delete(sequence);
        queue.wake?.();
      };
      const completed = task.fn(selected).then(
        (value) => {
          finish();
          task.resolve(value);
        },
        (error: unknown) => {
          finish();
          task.reject(error);
        },
      );
      if (task.exclusiveUntil) {
        await Promise.race([completed, task.exclusiveUntil.catch(() => completed)]);
      }
    }
  } finally {
    queue.drainPromise = null;
    queue.wake = undefined;
    queues.delete(storePath);
    drain.resolve();
    for (const notify of queue.drainWaiters ?? []) {
      notify();
    }
  }
}

export async function runQueuedStoreWrite<T>(params: {
  queues: StoreWriterQueues;
  storePath: string;
  label: string;
  fn: () => Promise<T>;
  reentrant?: boolean;
  batchOwner?: object;
  timing?: StoreWriterTiming;
  keys?: readonly string[];
  sharedKeys?: readonly string[];
  waitingKeys?: readonly string[];
  waitingSharedKeys?: readonly string[];
  exclusiveUntil?: Promise<void>;
  resource?: { alternatives: readonly string[]; acquire(key: string): void };
  signal?: AbortSignal;
}): Promise<T> {
  if (!params.storePath || typeof params.storePath !== "string") {
    throw new Error(
      `${params.label}: storePath must be a non-empty string, got ${JSON.stringify(
        params.storePath,
      )}`,
    );
  }
  params.signal?.throwIfAborted();
  const keys = params.keys?.length ? new Set(params.keys) : undefined;
  const sharedKeys = params.sharedKeys?.length ? new Set(params.sharedKeys) : undefined;
  if (sharedKeys && !keys) {
    throw new Error("Shared barriers require a keyed operation");
  }
  if (
    params.exclusiveUntil &&
    (!keys || params.resource || params.reentrant || params.waitingKeys)
  ) {
    throw new Error("Exclusive setup requires a non-reentrant writer with fixed keys");
  }
  if (params.resource && (!keys || !params.resource.alternatives.length || params.reentrant)) {
    throw new Error("A pooled writer requires non-reentrant keyed admission");
  }
  if (
    params.reentrant === true &&
    isActiveStoreWriter(params.queues, params.storePath, keys, sharedKeys)
  ) {
    if (params.batchOwner) {
      let blocked = false;
      for (const task of params.queues.get(params.storePath)?.pending ?? []) {
        if (task.batchOwner !== params.batchOwner) {
          blocked = true;
        } else if (blocked) {
          throw new Error(
            "Cannot flush a queued batch across an earlier store operation; retry after release",
          );
        }
      }
    }
    if (params.timing) {
      params.timing.reentrant = true;
      params.timing.startedAt = performance.now();
    }
    try {
      return await params.fn();
    } finally {
      if (params.timing) {
        params.timing.finishedAt = performance.now();
      }
    }
  }
  const runInAsyncContext = AsyncLocalStorage.snapshot();
  let existingQueue = params.queues.get(params.storePath);
  if (!existingQueue) {
    existingQueue = { pending: [], drainPromise: null };
    params.queues.set(params.storePath, existingQueue);
  }
  const queue = existingQueue;
  let detach = () => {};
  const completion = new Promise<T>((resolve, reject) => {
    detach = () => params.signal?.removeEventListener("abort", abort);
    const abort = () => {
      const index = queue.pending.indexOf(task);
      if (index !== -1) {
        queue.pending.splice(index, 1);
        task.reject(params.signal?.reason);
        queue.wake?.();
      }
    };
    queue.lastOrder = (queue.lastOrder ?? 0) + 1;
    const task: StoreWriterTask = {
      order: queue.lastOrder,
      batchOwner: params.batchOwner,
      keys,
      sharedKeys,
      alternatives: params.resource?.alternatives.slice(),
      waitingKeys: params.waitingKeys?.slice(),
      waitingSharedKeys: params.waitingSharedKeys?.slice(),
      exclusiveUntil: params.exclusiveUntil,
      fn: async (selected) => {
        detach();
        return await runInAsyncContext(
          runActiveStoreWriter,
          params.queues,
          params.storePath,
          () => {
            if (selected !== undefined) {
              params.resource!.acquire(selected);
            }
            return params.fn();
          },
          params.timing,
          selected === undefined ? keys : new Set([...(keys ?? []), selected]),
          sharedKeys,
        );
      },
      resolve: (value) => resolve(value as T),
      reject,
    };
    queue.pending.push(task);
    queue.wake?.();
    params.signal?.addEventListener("abort", abort, { once: true });
    runInDetachedAsyncContext(() => void drainStoreWriterQueue(params.queues, params.storePath));
  });
  if (params.signal) {
    void completion.then(detach, detach);
  }
  return await completion;
}

export function clearStoreWriterQueuesForTest(queues: StoreWriterQueues, message: string): void {
  for (const [storePath, queue] of queues) {
    for (const task of queue.pending) {
      task.reject(new Error(message));
    }
    queue.pending.length = 0;
    queue.wake?.();
    if (!queue.drainPromise) {
      queues.delete(storePath);
    }
  }
}
