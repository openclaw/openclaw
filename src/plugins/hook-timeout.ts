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
  options: { unref?: boolean; promptHookWait?: PromptHookWaitOwner; startedAtMs?: number } = {},
): Promise<T> => {
  void trackAsyncWork(() => promise).catch(() => {});
  const owner = options.promptHookWait;
  const signal = owner?.signal;
  const deadlineAtMs = (options.startedAtMs ?? Date.now()) + timeoutMs;
  const wait = signal?.aborted
    ? undefined
    : owner?.watchdog?.beginWait({
        kind: "runtime_owned",
        releaseStartsSemanticWindow: true,
        deadlineAtMs,
        isCurrent: () => !signal?.aborted && (owner.isCurrent?.() ?? true),
      });
  const abortListener = wait && signal ? addAbortListener(signal, () => wait.close()) : undefined;
  const timedOut = (): never => {
    throw new Error(`timed out after ${timeoutMs}ms`);
  };
  let completed = false;
  try {
    const result = await raceWithTimeout(
      promise,
      options.startedAtMs === undefined ? timeoutMs : Math.max(0, deadlineAtMs - Date.now()),
      timedOut,
      { ref: !options.unref },
    );
    if (options.startedAtMs !== undefined && Date.now() >= deadlineAtMs) {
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
