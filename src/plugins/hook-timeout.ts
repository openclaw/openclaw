import { addAbortListener } from "node:events";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import type { SessionControllerWatchdog } from "../sessions/session-controller.watchdog.types.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { HOOK_REPLACED } from "./hook-dispatch-replacement.js";

export type PromptHookWaitOwner = {
  watchdog?: Pick<SessionControllerWatchdog, "beginWait">;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
};

export const withHookTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  options: {
    unref?: boolean;
    promptHookWait?: PromptHookWaitOwner;
    startedAt?: { monotonicMs: number; wallMs: number };
  } = {},
): Promise<T> => {
  void trackAsyncWork(() => promise).catch(() => {});
  const owner = options.promptHookWait;
  const signal = owner?.signal;
  const start = options.startedAt;
  const wait = signal?.aborted
    ? undefined
    : owner?.watchdog?.beginWait({
        kind: "deferred_maintenance",
        releaseStartsSemanticWindow: true,
        deadlineAtMs: (start?.wallMs ?? Date.now()) + timeoutMs,
        isCurrent: () => !signal?.aborted && (owner.isCurrent?.() ?? true),
      });
  const abortListener = wait && signal ? addAbortListener(signal, () => wait.close()) : undefined;
  const timedOut = (): never => {
    throw new Error(`timed out after ${timeoutMs}ms`);
  };
  let completed = false;
  try {
    const remainingMs = start
      ? Math.max(0, Math.ceil(timeoutMs - (performance.now() - start.monotonicMs)))
      : timeoutMs;
    const result = await raceWithTimeout(promise, remainingMs, timedOut, { ref: !options.unref });
    if (start && performance.now() - start.monotonicMs >= timeoutMs) {
      timedOut();
    }
    completed = result !== HOOK_REPLACED;
    return result;
  } finally {
    abortListener?.[Symbol.dispose]();
    if (!signal?.aborted) {
      wait?.close(completed);
    }
  }
};
