import type { QueueSettings } from "../auto-reply/reply/queue/types.js";
import type { createDraftStreamLoop } from "../channels/draft-stream-loop.js";
import type { AssistantTextSnapshot } from "../gateway/agent-event-assistant-text.js";
import { getAgentRunContext } from "../infra/agent-run-registry.js";
import type { ImageContent } from "../llm/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { buildCollectPrompt } from "../utils/queue-helpers.js";
import { resolveLocalRunShutdownGraceMs } from "./local-run-shutdown.js";

export type LocalQueuedPromptItem = {
  message: string;
  images?: ImageContent[];
};

export type LocalRunState = {
  sessionKey: string;
  agentId: string;
  controller: AbortController;
  buffer: string;
  assistantScope?: AssistantTextSnapshot["scope"];
  managedMediaUrls: Set<string>;
  lastBroadcastText?: string;
  textUpdates?: ReturnType<typeof createDraftStreamLoop<boolean>>;
  question?: string;
  explicitFollowup?: true;
  finishing: boolean;
  lifecycleEnded: boolean;
  lifecycleStopReason?: string;
  lifecycleYielded?: boolean;
  toolErrorSummary?: string;
  localModelMayStillBeFinishing?: true;
  terminalState?: "provisional" | "final";
  registered: boolean;
  pendingQueue?: {
    mode: "followup" | "collect";
    items: LocalQueuedPromptItem[];
    debounceMs: number;
    lastEnqueuedAt: number;
    dropPolicy: NonNullable<QueueSettings["dropPolicy"]>;
    overflowMessages: string[];
  };
  queuedAfter?: QueuedSessionRun;
  promise?: Promise<void>;
  queuedRunReady: Promise<void>;
  markQueuedRunReady: () => void;
};

export type QueuedSessionRun = {
  runId: string;
  run: LocalRunState;
  promise: Promise<void>;
};

export function createLocalRunState(
  runId: string,
  initial: Pick<
    LocalRunState,
    "sessionKey" | "agentId" | "question" | "explicitFollowup" | "pendingQueue" | "queuedAfter"
  >,
): LocalRunState {
  const controller = new AbortController();
  const readiness = createDeferredCore();
  const run: LocalRunState = {
    ...initial,
    controller,
    buffer: "",
    managedMediaUrls: new Set(),
    finishing: false,
    lifecycleEnded: false,
    registered: false,
    queuedRunReady: readiness.promise,
    markQueuedRunReady: readiness.resolve,
  };
  controller.signal.addEventListener(
    "abort",
    () => {
      if (getAgentRunContext(runId)?.localModelWait) {
        run.localModelMayStillBeFinishing = true;
      }
    },
    { once: true },
  );
  return run;
}

export function timeoutSecondsFromMs(timeoutMs?: number): string | undefined {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    return undefined;
  }
  return String(Math.max(0, Math.ceil(timeoutMs / 1000)));
}

export function formatLocalQueuedItemSummary(item: LocalQueuedPromptItem): string {
  const imageCount = item.images?.length ?? 0;
  if (!imageCount) {
    return item.message;
  }
  const imageLabel = imageCount === 1 ? "[1 image attached]" : `[${imageCount} images attached]`;
  return item.message.trim().length > 0 ? `${item.message}\n${imageLabel}` : imageLabel;
}

export function buildLocalQueuedPrompt(queue: NonNullable<LocalRunState["pendingQueue"]>): {
  message: string;
  images?: ImageContent[];
} {
  const images = queue.items.flatMap((item) => item.images ?? []);
  if (queue.overflowMessages.length === 0 && queue.items.length === 1) {
    return {
      message: queue.items[0]?.message ?? "",
      ...(images.length > 0 ? { images } : {}),
    };
  }
  const messages = [
    ...queue.overflowMessages,
    ...queue.items.map((item) =>
      item.message.trim().length > 0 ? item.message : formatLocalQueuedItemSummary(item),
    ),
  ];
  return {
    message:
      messages.length > 1
        ? buildCollectPrompt({
            title: "[Queued messages while agent was busy]",
            items: messages,
            renderItem: (message, index) => `---\nQueued #${index + 1}\n${message}`,
          })
        : (messages[0] ?? ""),
    ...(images.length > 0 ? { images } : {}),
  };
}

export async function waitForLocalRunShutdown(promises: Promise<void>[]): Promise<boolean> {
  if (promises.length === 0) {
    return true;
  }
  const timeoutMs = resolveLocalRunShutdownGraceMs();
  if (timeoutMs <= 0) {
    return false;
  }
  return await settlesWithin(Promise.allSettled(promises), timeoutMs);
}

export async function waitForQueuedLocalRun(
  previousRun: QueuedSessionRun,
  runId: string,
): Promise<void> {
  await previousRun.run.queuedRunReady;
  if (previousRun.run.controller.signal.aborted && previousRun.run.queuedAfter) {
    return await waitForQueuedLocalRun(previousRun.run.queuedAfter, runId);
  }
  if (!previousRun.run.finishing && !previousRun.run.lifecycleEnded) {
    await previousRun.promise;
    return;
  }
  const timeoutMs = resolveLocalRunShutdownGraceMs();
  if (timeoutMs <= 0 || !(await settlesWithin(previousRun.promise, timeoutMs))) {
    throw new Error(
      `timed out waiting for previous local run to finish post-turn maintenance for ${runId}`,
    );
  }
}

export function isSameLocalRunScope(
  run: LocalRunState,
  params: { sessionKey: string; agentId?: string },
) {
  return (
    run.sessionKey === params.sessionKey &&
    (params.sessionKey !== "global" || run.agentId === params.agentId)
  );
}
