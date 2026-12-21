import {
  DEFAULT_QUEUE_CAP,
  DEFAULT_QUEUE_DEBOUNCE_MS,
  DEFAULT_QUEUE_DROP,
} from "../auto-reply/reply/queue/state.js";
import type { QueueSettings } from "../auto-reply/reply/queue/types.js";
import type { ImageContent } from "../llm/types.js";
import { applyQueueDropPolicy } from "../utils/queue-helpers.js";
import {
  formatLocalQueuedItemSummary,
  isSameLocalRunScope,
  type LocalQueuedPromptItem,
  type LocalRunState,
  type QueuedSessionRun,
} from "./embedded-local-run.js";

export function findQueuedSessionRun(
  runs: ReadonlyMap<string, LocalRunState>,
  params: { sessionKey: string; agentId?: string },
): QueuedSessionRun | undefined {
  let queuedAfter: QueuedSessionRun | undefined;
  for (const [runId, run] of runs) {
    if (isSameLocalRunScope(run, params) && !run.question && run.promise) {
      queuedAfter = { runId, run, promise: run.promise };
    }
  }
  return queuedAfter;
}

type LocalPendingMessage = {
  run: LocalRunState;
  itemIndex: number;
  item: LocalQueuedPromptItem;
};

export function enqueuePendingLocalMessage(
  runs: ReadonlyMap<string, LocalRunState>,
  params: {
    runScope: { sessionKey: string; agentId?: string };
    message: string;
    images?: ImageContent[];
    settings: QueueSettings;
  },
):
  | { kind: "handled"; runId: string }
  | { kind: "rejected" }
  | { kind: "enqueue"; queue: NonNullable<LocalRunState["pendingQueue"]> } {
  const pendingMessages: LocalPendingMessage[] = [];
  for (const run of runs.values()) {
    if (isSameLocalRunScope(run, params.runScope) && run.pendingQueue) {
      run.pendingQueue.items.forEach((item, itemIndex) => {
        pendingMessages.push({ run, itemIndex, item });
      });
    }
  }
  const overflowMessages: string[] = [];
  const overflowQueue = {
    items: [...pendingMessages],
    cap: params.settings.cap ?? DEFAULT_QUEUE_CAP,
    dropPolicy: params.settings.dropPolicy ?? DEFAULT_QUEUE_DROP,
  };
  const admitted = applyQueueDropPolicy({
    queue: overflowQueue,
    onDrop: (dropped) => {
      if (overflowQueue.dropPolicy === "summarize") {
        overflowMessages.push(...dropped.map((entry) => formatLocalQueuedItemSummary(entry.item)));
      }
    },
  });
  if (!admitted) {
    return { kind: "rejected" };
  }

  const retained = new Set(overflowQueue.items);
  const droppedByRun = new Map<LocalRunState, number[]>();
  for (const dropped of pendingMessages) {
    if (retained.has(dropped)) {
      continue;
    }
    const indices = droppedByRun.get(dropped.run) ?? [];
    indices.push(dropped.itemIndex);
    droppedByRun.set(dropped.run, indices);
  }
  const inheritedOverflowMessages: string[] = [];
  for (const [run, indices] of droppedByRun) {
    for (const index of indices.toSorted((a, b) => b - a)) {
      run.pendingQueue?.items.splice(index, 1);
    }
    if (run.pendingQueue?.items.length === 0) {
      inheritedOverflowMessages.push(...run.pendingQueue.overflowMessages);
      run.controller.abort();
    }
  }
  overflowMessages.unshift(...inheritedOverflowMessages);

  const enqueuedAt = Date.now();
  for (const run of runs.values()) {
    if (!isSameLocalRunScope(run, params.runScope) || !run.pendingQueue) {
      continue;
    }
    run.pendingQueue.lastEnqueuedAt = enqueuedAt;
    run.pendingQueue.debounceMs = params.settings.debounceMs ?? DEFAULT_QUEUE_DEBOUNCE_MS;
  }

  const nextItem: LocalQueuedPromptItem = {
    message: params.message,
    ...(params.images?.length ? { images: params.images } : {}),
  };

  if (params.settings.mode === "collect") {
    const target = [...runs.entries()].findLast(
      ([, run]) => isSameLocalRunScope(run, params.runScope) && run.pendingQueue,
    );
    const targetQueue = target?.[1].pendingQueue;
    if (target && targetQueue?.mode === "collect" && !target[1].controller.signal.aborted) {
      const [targetRunId] = target;
      targetQueue.items.push(nextItem);
      targetQueue.dropPolicy = params.settings.dropPolicy ?? DEFAULT_QUEUE_DROP;
      targetQueue.overflowMessages.push(...overflowMessages);
      return { kind: "handled", runId: targetRunId };
    }
  }

  return {
    kind: "enqueue",
    queue: {
      mode: params.settings.mode === "collect" ? "collect" : "followup",
      items: [nextItem],
      debounceMs: params.settings.debounceMs ?? DEFAULT_QUEUE_DEBOUNCE_MS,
      lastEnqueuedAt: enqueuedAt,
      dropPolicy: params.settings.dropPolicy ?? DEFAULT_QUEUE_DROP,
      overflowMessages,
    },
  };
}
