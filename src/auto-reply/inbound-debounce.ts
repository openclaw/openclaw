import {
  resolveNonNegativeIntegerOption,
  resolveOptionalIntegerOption,
} from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { toErrorObject } from "../infra/errors.js";
import { runWithGatewayIndependentRootWorkContinuation } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import type { FollowupQueueDisposition } from "./get-reply-options.types.js";

export function resolveInboundDebounceMs(params: {
  cfg: OpenClawConfig;
  channel: string;
  overrideMs?: number;
}): number {
  const inbound = params.cfg.messages?.inbound;
  return (
    resolveOptionalIntegerOption(params.overrideMs, { min: 0 }) ??
    inbound?.byChannel?.[params.channel] ??
    inbound?.debounceMs ??
    0
  );
}

type InboundDebounceAdmissionResult = void | { error: unknown };

type DebounceBuffer<T> = {
  items: T[];
  timeout: ReturnType<typeof setTimeout> | null;
  debounceMs: number;
  flushDeadlineMs: number;
  releaseReady: () => void;
  task: Promise<InboundDebounceAdmissionResult>;
};

type InboundDebounceFlush = {
  admission: Promise<void>;
  completion: Promise<void>;
};

const failedAdmissions = new WeakMap<Promise<void>, { error: unknown }>();

type InboundDebounceAdmissionLifecycleInput = {
  abortSignal?: AbortSignal;
  onAdopted?: () => void | Promise<void>;
  onDeferred?: () => boolean | void;
  onDeferredHeartbeat?: () => void;
  deferredHeartbeatIntervalMs?: number;
  onAdoptionFinalizing?: () => void;
  onFailed?: (error: unknown) => void | Promise<void>;
  onAbandoned?: () => void | Promise<void>;
  onDropped?: (reason: FollowupQueueDisposition) => void | Promise<void>;
};

type InboundDebounceAdmissionLifecycle = {
  abortSignal: AbortSignal;
  onAdopted: () => Promise<void>;
  onDeferred: () => boolean | void;
  onDeferredHeartbeat?: () => void;
  deferredHeartbeatIntervalMs?: number;
  onAdoptionFinalizing: () => void;
  onFailed?: (error: unknown) => Promise<void>;
  onAbandoned: () => Promise<void>;
  onDropped?: (reason: FollowupQueueDisposition) => Promise<void>;
};

function createInboundDebounceFlush(params: {
  lifecycle?: InboundDebounceAdmissionLifecycleInput;
  dispatch: (lifecycle: InboundDebounceAdmissionLifecycle) => Promise<void>;
}): InboundDebounceFlush {
  let admitted = false;
  const { promise: admission, resolve: resolveAdmission } = createDeferredCore();
  const markAdmitted = () => {
    admitted = true;
    resolveAdmission();
  };
  const markFailed = (error: unknown) => {
    if (!admitted) {
      failedAdmissions.set(admission, { error });
      markAdmitted();
    }
  };
  const source = params.lifecycle;
  const lifecycle: InboundDebounceAdmissionLifecycle = {
    abortSignal: source?.abortSignal ?? new AbortController().signal,
    onAdopted: async () => {
      await source?.onAdopted?.();
      markAdmitted();
    },
    onDeferred: () => {
      const accepted = source?.onDeferred?.();
      if (accepted !== false) {
        markAdmitted();
      }
      return accepted;
    },
    onDeferredHeartbeat: () => source?.onDeferredHeartbeat?.(),
    deferredHeartbeatIntervalMs: source?.deferredHeartbeatIntervalMs,
    onAdoptionFinalizing: () => source?.onAdoptionFinalizing?.(),
    onFailed: source?.onFailed
      ? async (error) => {
          try {
            await source.onFailed?.(error);
          } finally {
            markFailed(error);
          }
        }
      : undefined,
    onAbandoned: async () => source?.onAbandoned?.(),
    onDropped: source?.onDropped
      ? async (reason) => {
          await source.onDropped?.(reason);
        }
      : undefined,
  };
  const completion = runWithGatewayIndependentRootWorkContinuation(
    async () => params.dispatch(lifecycle),
    "channel:inbound-dispatch",
  )
    .catch(async (error: unknown) => {
      const failure = toErrorObject(error, "Inbound debounce dispatch failed");
      if (!admitted) {
        if (lifecycle.onFailed) {
          await Promise.allSettled([lifecycle.onFailed(failure)]);
        }
        markFailed(failure);
      }
      throw failure;
    })
    .finally(markAdmitted);
  return { admission, completion };
}

const DEFAULT_MAX_TRACKED_KEYS = 2048;
const MAX_DEBOUNCE_WINDOW_MULTIPLIER = 5;

export type InboundDebounceCreateParams<T> = {
  debounceMs: number;
  maxTrackedKeys?: number;
  maxWaitMs?: number | ((item: T) => number | undefined);
  buildKey: (item: T) => string | null | undefined;
  shouldDebounce?: (item: T) => boolean;
  shouldHoldFlush?: (items: readonly T[]) => boolean | Promise<boolean>;
  resolveDebounceMs?: (item: T, pending?: readonly T[]) => number | undefined;
  canAppend?: (item: T, pending: readonly T[]) => boolean;
  serializeImmediate?: boolean;
  onFlush: (items: T[], createFlush: typeof createInboundDebounceFlush) => InboundDebounceFlush;
  onError?: (err: unknown, items: T[]) => void;
  onCancel?: (items: T[]) => void;
};

export function createInboundDebouncer<T>(params: InboundDebounceCreateParams<T>): {
  enqueue: (item: T) => Promise<void>;
  shouldBuffer: (item: T) => boolean;
  flushKey: (key: string) => Promise<void>;
  flushMatching?: (key: string, matches: (item: T) => boolean) => Promise<void>;
  prepareFlushMatching?: (key: string, matches: (item: T) => boolean) => () => Promise<void>;
  updatePendingMatching?: (
    key: string,
    matches: (item: T) => boolean,
    update: (item: T) => void,
  ) => boolean;
  cancelKey: (key: string) => boolean;
  drain: () => Promise<void>;
} {
  const buffers = new Map<string, DebounceBuffer<T>>();
  const pendingBuffers = new Map<string, Set<DebounceBuffer<T>>>();
  const pendingImmediate = new Map<
    string,
    Set<{ items: T[]; task?: Promise<InboundDebounceAdmissionResult> }>
  >();
  const keyChains = new Map<string, Promise<void>>();
  const activeCompletions = new Map<
    Promise<InboundDebounceAdmissionResult>,
    { items: T[]; admission: Promise<InboundDebounceAdmissionResult> }
  >();
  const defaultDebounceMs = resolveNonNegativeIntegerOption(params.debounceMs, 0);
  const maxTrackedKeys = Math.max(1, Math.trunc(params.maxTrackedKeys ?? DEFAULT_MAX_TRACKED_KEYS));

  const resolveDebounceMs = (item: T, pending?: readonly T[]) => {
    const resolved = params.resolveDebounceMs?.(item, pending);
    return resolveNonNegativeIntegerOption(resolved, defaultDebounceMs);
  };

  const resolvePending = (item: T, key: string) => {
    const buffer = buffers.get(key);
    return buffer && (params.canAppend?.(item, buffer.items) ?? true) ? buffer : undefined;
  };
  const shouldBuffer = (item: T): boolean => {
    const key = params.buildKey(item);
    return Boolean(
      key &&
      resolveDebounceMs(item, resolvePending(item, key)?.items) > 0 &&
      (params.shouldDebounce?.(item) ?? true),
    );
  };

  const notifyObserver = (notify: () => void) => {
    try {
      notify();
    } catch {}
  };
  const reportFlushError = (error: unknown, items: T[]) =>
    notifyObserver(() => params.onError?.(error, items));
  const cancelItems = (items: T[]) => notifyObserver(() => params.onCancel?.(items));

  const runFlush = async (items: T[]) => {
    let flush: InboundDebounceFlush;
    try {
      // SAFETY: Released plugins return PromiseLike<void>; current callbacks return lifecycle objects.
      const result = params.onFlush(items, createInboundDebounceFlush) as
        | InboundDebounceFlush
        | PromiseLike<void>;
      if ("then" in result) {
        const completion = Promise.resolve(result);
        flush = { admission: completion, completion };
      } else {
        flush = result;
      }
    } catch (err) {
      reportFlushError(err, items);
      return { error: err };
    }
    let reported = false;
    const reportOnce = (err: unknown) => {
      if (!reported) {
        reported = true;
        reportFlushError(err, items);
      }
      return { error: err };
    };
    const admission = flush.admission.then(() => failedAdmissions.get(flush.admission), reportOnce);
    const completion = flush.completion.catch(reportOnce);
    const outcome = Promise.race([admission, completion]);
    activeCompletions.set(completion, { items, admission: outcome });
    void completion.then(() => activeCompletions.delete(completion));
    return outcome;
  };

  const untrackKeyTask = (key: string, settled: Promise<void>) => {
    if (keyChains.get(key) === settled) {
      keyChains.delete(key);
    }
  };

  const enqueueKeyTask = (key: string, task: () => Promise<InboundDebounceAdmissionResult>) => {
    const previous = keyChains.get(key);
    const next = previous ? previous.then(task) : task();
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    keyChains.set(key, settled);
    void settled.then(() => untrackKeyTask(key, settled));
    return next;
  };

  const enqueueImmediate = (key: string, item: T) => {
    const items = [item];
    const pending =
      pendingImmediate.get(key) ??
      new Set<{ items: T[]; task?: Promise<InboundDebounceAdmissionResult> }>();
    const entry: { items: T[]; task?: Promise<InboundDebounceAdmissionResult> } = { items };
    pending.add(entry);
    pendingImmediate.set(key, pending);
    entry.task = enqueueKeyTask(key, async () => {
      pending.delete(entry);
      if (pending.size === 0) {
        pendingImmediate.delete(key);
      }
      if (items.length > 0) {
        return runFlush(items);
      }
      return undefined;
    });
    return entry.task;
  };

  const detachBuffer = (key: string, buffer: DebounceBuffer<T>) => {
    if (buffers.get(key) === buffer) {
      buffers.delete(key);
    }
    if (buffer.timeout) {
      clearTimeout(buffer.timeout);
      buffer.timeout = null;
    }
  };

  const flushBuffer = (key: string, buffer: DebounceBuffer<T>) => {
    detachBuffer(key, buffer);
    buffer.releaseReady();
    return buffer.task;
  };

  const updatePendingMatching = (
    key: string,
    matches: (item: T) => boolean,
    update: (item: T) => void,
  ): boolean => {
    let found = false;
    for (const pending of [
      ...(pendingBuffers.get(key) ?? []),
      ...(pendingImmediate.get(key) ?? []),
    ]) {
      for (const item of pending.items) {
        if (matches(item)) {
          update(item);
          found = true;
        }
      }
    }
    return found;
  };

  const prepareFlushMatching = (key: string, matches: (item: T) => boolean) => {
    const tasks: Promise<InboundDebounceAdmissionResult>[] = [];
    for (const buffer of pendingBuffers.get(key) ?? []) {
      if (buffer.items.some(matches)) {
        tasks.push(buffer.task);
      }
    }
    for (const entry of pendingImmediate.get(key) ?? []) {
      if (entry.task && entry.items.some(matches)) {
        tasks.push(entry.task);
      }
    }
    for (const active of activeCompletions.values()) {
      if (active.items.some((item) => params.buildKey(item) === key && matches(item))) {
        tasks.push(active.admission);
      }
    }
    return async () => {
      const buffer = buffers.get(key);
      if (buffer && tasks.includes(buffer.task)) {
        void flushBuffer(key, buffer);
      }
      for (const result of await Promise.all(tasks)) {
        if (result) {
          throw result.error;
        }
      }
    };
  };

  const flushMatching = async (key: string, matches: (item: T) => boolean) =>
    prepareFlushMatching(key, matches)();

  const flushKey = async (key: string) => {
    const buffer = buffers.get(key);
    if (!buffer) {
      return;
    }
    await flushBuffer(key, buffer);
  };

  const cancelKey = (key: string): boolean => {
    const pending = pendingBuffers.get(key);
    if (!pending?.size && !keyChains.has(key)) {
      return false;
    }
    for (const buffer of pending ?? []) {
      detachBuffer(key, buffer);
      const canceledItems = buffer.items;
      buffer.items = [];
      cancelItems(canceledItems);
      buffer.releaseReady();
    }
    for (const { items } of pendingImmediate.get(key) ?? []) {
      if (items.length > 0) {
        cancelItems(items.splice(0));
      }
    }
    pendingBuffers.delete(key);
    return true;
  };

  const settleQuietFlush = async (key: string, buffer: DebounceBuffer<T>): Promise<void> => {
    if (!params.shouldHoldFlush || performance.now() >= buffer.flushDeadlineMs) {
      await flushBuffer(key, buffer);
      return;
    }
    buffer.timeout = setTimeout(
      () => {
        void flushBuffer(key, buffer);
      },
      Math.max(0, buffer.flushDeadlineMs - performance.now()),
    );
    buffer.timeout.unref?.();
    let shouldHold: boolean;
    try {
      shouldHold = await params.shouldHoldFlush(buffer.items);
    } catch {
      shouldHold = false;
    }
    if (buffers.get(key) !== buffer) {
      return;
    }
    if (shouldHold) {
      scheduleFlush(key, buffer);
    } else {
      await flushBuffer(key, buffer);
    }
  };

  const scheduleFlush = (key: string, buffer: DebounceBuffer<T>) => {
    if (buffer.timeout) {
      clearTimeout(buffer.timeout);
    }
    const delayMs = Math.min(
      buffer.debounceMs,
      Math.max(0, buffer.flushDeadlineMs - performance.now()),
    );
    buffer.timeout = setTimeout(() => {
      if (params.shouldHoldFlush) {
        void settleQuietFlush(key, buffer);
      } else {
        void flushBuffer(key, buffer);
      }
    }, delayMs);
    buffer.timeout.unref?.();
  };

  const enqueue = async (item: T) => {
    const key = params.buildKey(item);
    const existing = key ? resolvePending(item, key) : undefined;
    const debounceMs = resolveDebounceMs(item, existing?.items);
    const canDebounce = debounceMs > 0 && (params.shouldDebounce?.(item) ?? true);

    if (!canDebounce || !key) {
      if (key && (buffers.has(key) || keyChains.has(key) || params.serializeImmediate)) {
        void flushKey(key);
        await enqueueImmediate(key, item);
        return;
      }
      await runFlush([item]);
      return;
    }

    if (existing) {
      existing.items.push(item);
      existing.debounceMs = debounceMs;
      scheduleFlush(key, existing);
      return;
    }
    if (buffers.has(key)) {
      void flushKey(key);
    }
    if (!(keyChains.has(key) || keyChains.size < maxTrackedKeys)) {
      await enqueueImmediate(key, item);
      return;
    }
    const { promise: ready, resolve: releaseReady } = createDeferredCore();
    const task = enqueueKeyTask(key, async () => {
      await ready;
      const pending = pendingBuffers.get(key);
      pending?.delete(buffer);
      if (pending?.size === 0) {
        pendingBuffers.delete(key);
      }
      if (buffer.items.length === 0) {
        return undefined;
      }
      return runFlush(buffer.items);
    });
    const buffer: DebounceBuffer<T> = {
      items: [item],
      timeout: null,
      debounceMs,
      flushDeadlineMs:
        performance.now() +
        Math.max(
          debounceMs,
          resolveNonNegativeIntegerOption(
            typeof params.maxWaitMs === "function" ? params.maxWaitMs(item) : params.maxWaitMs,
            debounceMs * MAX_DEBOUNCE_WINDOW_MULTIPLIER,
          ),
        ),
      releaseReady,
      task,
    };
    buffers.set(key, buffer);
    const pending = pendingBuffers.get(key) ?? new Set<DebounceBuffer<T>>();
    pending.add(buffer);
    pendingBuffers.set(key, pending);
    scheduleFlush(key, buffer);
  };

  const drain = async () => {
    while (keyChains.size > 0 || activeCompletions.size > 0) {
      await Promise.all([...keyChains.values(), ...activeCompletions.keys()]);
    }
  };

  return {
    enqueue,
    shouldBuffer,
    flushKey,
    flushMatching,
    prepareFlushMatching,
    updatePendingMatching,
    cancelKey,
    drain,
  };
}
