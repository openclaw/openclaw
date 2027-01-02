import { addAbortListener } from "node:events";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import type { SessionControllerWatchdog } from "../sessions/session-controller.watchdog.types.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";

export type PromptHookWaitOwner = {
  watchdog?: Pick<SessionControllerWatchdog, "beginWait">;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
};

export const withHookTimeout = async <T>(
  promise: Promise<T>,
  timeoutMs: number,
  options: { unref?: boolean; promptHookWait?: PromptHookWaitOwner } = {},
): Promise<T> => {
  void trackAsyncWork(() => promise).catch(() => {});
  const owner = options.promptHookWait;
  const signal = owner?.signal;
  const wait = signal?.aborted
    ? undefined
    : owner?.watchdog?.beginWait({
        kind: "runtime_owned",
        releaseStartsSemanticWindow: true,
        deadlineAtMs: Date.now() + timeoutMs,
        isCurrent: () => !signal?.aborted && (owner.isCurrent?.() ?? true),
      });
  const abortListener = wait && signal ? addAbortListener(signal, () => wait.close()) : undefined;
  let completed = false;
  try {
    const result = await raceWithTimeout(
      promise,
      timeoutMs,
      () => {
        throw new Error(`timed out after ${timeoutMs}ms`);
      },
      { ref: !options.unref },
    );
    completed = true;
    return result;
  } finally {
    abortListener?.[Symbol.dispose]();
    if (!signal?.aborted) {
      wait?.close(completed);
    }
  }
};
