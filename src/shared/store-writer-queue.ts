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

type StoreWriterTask = {
  resolveKeys?: (contended: boolean) => Promise<ReadonlySet<string> | undefined>;
  resolving?: boolean;
  keys?: ReadonlySet<string>;
  sharedKeys?: ReadonlySet<string>;
  timing?: StoreWriterTiming;
  fn: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
};

export type StoreWriterQueue = {
  pending: StoreWriterTask[];
  drainPromise: Promise<void> | null;
  drainWaiters?: Set<() => void>;
  wake?: () => void;
  activeExclusiveKeys?: Set<string>;
  activeUnscoped?: number;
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

export function captureStoreWriterOwnership(): () => boolean {
  const owner = activeStoreWriters.getStore();
  return () => {
    for (let current = activeStoreWriters.getStore(); current; current = current.parent) {
      if (current === owner) {
        return current.active;
      }
    }
    return false;
  };
}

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

export function hasActiveStoreWriter(queues: StoreWriterQueues, storePath: string): boolean {
  if (!queues.has(storePath)) {
    return false;
  }
  let active = activeStoreWriters.getStore();
  while (active) {
    if (active.active && active.queues === queues && active.storePath === storePath) {
      return true;
    }
    active = active.parent;
  }
  return false;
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
      const heldShared = active.sharedKeys;
      if (heldShared) {
        if (keys || !sharedKeys || [...sharedKeys].some((key) => !heldShared.has(key))) {
          throw new Error("Cannot expand an active store writer's keys");
        }
        return true;
      }
      const heldKeys = active.keys;
      if (heldKeys) {
        const requested = keys ?? sharedKeys;
        if (!requested || [...requested].some((key) => !heldKeys.has(key))) {
          throw new Error("Cannot expand an active store writer's keys");
        }
      }
      return true;
    }
    active = active.parent;
  }
  return false;
}

export function hasConflictingStoreWriter(
  queues: StoreWriterQueues,
  storePath: string,
  scopeKeys?: ReadonlySet<string>,
): boolean {
  const queue = queues.get(storePath);
  if (!queue) {
    return false;
  }
  if (!scopeKeys || scopeKeys.size === 0) {
    return true;
  }
  if ((queue.activeUnscoped ?? 0) > 0) {
    return true;
  }
  if (queue.activeExclusiveKeys) {
    for (const key of scopeKeys) {
      if (queue.activeExclusiveKeys.has(key)) {
        return true;
      }
    }
  }
  for (const pending of queue.pending) {
    if ((!pending.keys && !pending.sharedKeys) || pending.resolveKeys) {
      return true;
    }
    if (pending.keys) {
      for (const key of scopeKeys) {
        if (pending.keys.has(key)) {
          return true;
        }
      }
    }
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
  const heldExclusive = new Set<string>();
  const heldShared = new Map<string, number>();
  queue.activeExclusiveKeys = heldExclusive;
  queue.activeUnscoped = 0;
  let active = 0;
  let changed = createDeferredCore();
  queue.wake = () => changed.resolve();
  let first = true;
  try {
    while (queue.pending.length > 0 || active > 0) {
      const blockedExclusive = new Set<string>();
      const blockedShared = new Set<string>();
      let task: StoreWriterTask | undefined;
      let contended = false;
      for (const pending of queue.pending) {
        const keys = pending.keys;
        const sharedKeys = pending.sharedKeys;
        if (!keys && !sharedKeys) {
          if (
            !pending.resolving &&
            active === 0 &&
            blockedExclusive.size === 0 &&
            blockedShared.size === 0
          ) {
            task = pending;
          }
          break;
        }
        const exclusiveConflict =
          keys !== undefined &&
          [...keys].some(
            (key) =>
              heldExclusive.has(key) ||
              heldShared.has(key) ||
              blockedExclusive.has(key) ||
              blockedShared.has(key),
          );
        const sharedConflict =
          sharedKeys !== undefined &&
          [...sharedKeys].some((key) => heldExclusive.has(key) || blockedExclusive.has(key));
        if (pending.resolveKeys) {
          if (!pending.resolving) {
            task = pending;
            contended = exclusiveConflict || sharedConflict;
          }
          break;
        }
        if (!exclusiveConflict && !sharedConflict) {
          task = pending;
          break;
        }
        if (keys) {
          for (const key of keys) {
            blockedExclusive.add(key);
          }
        }
        if (sharedKeys) {
          for (const key of sharedKeys) {
            blockedShared.add(key);
          }
        }
      }
      if (!task) {
        await changed.promise;
        changed = createDeferredCore();
        continue;
      }
      const wait = claimStoreWriterTurn(first);
      if (wait) {
        await wait;
        continue;
      }
      first = false;
      const index = queue.pending.indexOf(task);
      if (index < 0) {
        continue;
      }
      if (task.resolveKeys) {
        const selected = task;
        selected.resolving = true;
        void task.resolveKeys(contended).then(
          (keys) => {
            selected.keys = keys;
            delete selected.resolveKeys;
            delete selected.resolving;
            queue.wake?.();
          },
          (error: unknown) => {
            const position = queue.pending.indexOf(selected);
            if (position !== -1) {
              queue.pending.splice(position, 1);
              selected.reject(error);
            }
            queue.wake?.();
          },
        );
        continue;
      }
      queue.pending.splice(index, 1);
      if (!task.keys && !task.sharedKeys) {
        queue.activeUnscoped = 1;
        try {
          await task.fn().then(task.resolve, task.reject);
        } finally {
          queue.activeUnscoped = 0;
        }
        continue;
      }
      const keys = task.keys;
      const sharedKeys = task.sharedKeys;
      if (keys) {
        for (const key of keys) {
          heldExclusive.add(key);
        }
      }
      if (sharedKeys) {
        for (const key of sharedKeys) {
          heldShared.set(key, (heldShared.get(key) ?? 0) + 1);
        }
      }
      active++;
      const finish = () => {
        if (keys) {
          for (const key of keys) {
            heldExclusive.delete(key);
          }
        }
        if (sharedKeys) {
          for (const key of sharedKeys) {
            const remaining = (heldShared.get(key) ?? 0) - 1;
            if (remaining <= 0) {
              heldShared.delete(key);
            } else {
              heldShared.set(key, remaining);
            }
          }
        }
        active--;
        queue.wake?.();
      };
      void task.fn().then(
        (value) => {
          finish();
          task.resolve(value);
        },
        (error: unknown) => {
          finish();
          task.reject(error);
        },
      );
    }
  } finally {
    queue.drainPromise = null;
    queue.wake = undefined;
    queue.activeExclusiveKeys = undefined;
    queue.activeUnscoped = 0;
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
  timing?: StoreWriterTiming;
  keys?: readonly string[];
  sharedKeys?: readonly string[];
  resolveKeys?: (contended: boolean) => Promise<readonly string[] | undefined>;
  onKeysResolved?: (keys: readonly string[] | undefined) => void;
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
  let keys = params.keys?.length ? new Set(params.keys) : undefined;
  const sharedKeys = params.sharedKeys?.length ? new Set(params.sharedKeys) : undefined;
  const resolveKeys = params.resolveKeys;
  const selectKeys =
    resolveKeys &&
    (async (contended: boolean) => {
      const resolved = await resolveKeys(contended);
      keys = resolved?.length ? new Set([...(keys ?? []), ...resolved]) : undefined;
      params.onKeysResolved?.(keys && [...keys]);
      return keys;
    });
  if (
    params.reentrant === true &&
    isActiveStoreWriter(params.queues, params.storePath, keys, sharedKeys)
  ) {
    if (params.timing) {
      params.timing.reentrant = true;
      params.timing.startedAt = performance.now();
    }
    try {
      if (selectKeys) {
        await selectKeys(false);
        if (!isActiveStoreWriter(params.queues, params.storePath, keys, sharedKeys)) {
          throw new Error("Store writer was released during key resolution");
        }
      }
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
    const task: StoreWriterTask = {
      resolveKeys: selectKeys && ((contended) => runInAsyncContext(selectKeys, contended)),
      keys,
      sharedKeys,
      timing: params.timing,
      fn: async () => {
        detach();
        return await runInAsyncContext(
          runActiveStoreWriter,
          params.queues,
          params.storePath,
          params.fn,
          params.timing,
          keys,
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
