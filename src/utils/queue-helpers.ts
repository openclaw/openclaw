import { expectDefined } from "@openclaw/normalization-core";
import type { QueueDropPolicy } from "../config/types.queue.js";
import { isFastTestRuntimeEnv } from "../infra/env.js";
import { sleep } from "./sleep.js";

export function countPendingQueueItems<T>(items: readonly T[], inFlight?: ReadonlySet<T>): number {
  if (!inFlight || inFlight.size === 0) {
    return items.length;
  }
  return items.reduce((count, item) => count + (inFlight.has(item) ? 0 : 1), 0);
}

export function applyQueueDropPolicy<T>(params: {
  queue: {
    items: T[];
    cap: number;
    dropPolicy: QueueDropPolicy;
  };
  onDrop?: (items: T[]) => void;
  inFlight?: ReadonlySet<T>;
  isProtected?: (item: T) => boolean;
}): boolean {
  const cap = params.queue.cap;
  const pendingCount = countPendingQueueItems(params.queue.items, params.inFlight);
  if (cap <= 0 || pendingCount < cap) {
    return true;
  }
  if (params.queue.dropPolicy === "new") {
    return false;
  }
  const requiredDrops = pendingCount - cap + 1;
  const dropIndices: number[] = [];
  for (const [index, item] of params.queue.items.entries()) {
    if (params.inFlight?.has(item) || params.isProtected?.(item) === true) {
      continue;
    }
    dropIndices.push(index);
    if (dropIndices.length === requiredDrops) {
      break;
    }
  }
  if (dropIndices.length < requiredDrops) {
    return false;
  }
  const dropped: T[] = [];
  for (let i = dropIndices.length - 1; i >= 0; i -= 1) {
    dropped.unshift(
      ...params.queue.items.splice(expectDefined(dropIndices[i], "victim indices entry at i"), 1),
    );
  }
  params.onDrop?.(dropped);
  return true;
}

export async function waitForQueueDebounce(
  queue: {
    debounceMs: number;
    lastEnqueuedAt: number;
  },
  abortSignal?: AbortSignal,
): Promise<void> {
  if (isFastTestRuntimeEnv()) {
    return;
  }
  const debounceMs = Math.max(0, queue.debounceMs);
  if (debounceMs <= 0 || abortSignal?.aborted) {
    return;
  }
  let observedEnqueuedAt: number | undefined;
  let observedMonoMs = 0;
  while (true) {
    const monoNowMs = performance.now();
    if (queue.lastEnqueuedAt !== observedEnqueuedAt) {
      observedEnqueuedAt = queue.lastEnqueuedAt;
      observedMonoMs = monoNowMs;
    }
    const quietMs = Math.max(Date.now() - queue.lastEnqueuedAt, monoNowMs - observedMonoMs);
    if (abortSignal?.aborted || quietMs >= debounceMs) {
      return;
    }
    await sleep(debounceMs - quietMs, abortSignal).catch(() => undefined);
  }
}

export function buildCollectPrompt<T>(params: {
  title: string;
  items: T[];
  renderItem: (item: T, index: number) => string;
}): string {
  const blocks: string[] = [params.title];
  params.items.forEach((item, idx) => {
    blocks.push(params.renderItem(item, idx));
  });
  return blocks.join("\n\n");
}
