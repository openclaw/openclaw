import {
  CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
  closeCodexStartupClientBestEffort,
  CodexAppServerUnsafeSubscriptionError,
  unsubscribeCodexThreadBestEffort,
} from "./attempt-client-cleanup.js";
import { releaseCodexAppServerLiveThread } from "./client-runtime.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexThreadLifecycleTimingTracker } from "./thread-lifecycle-timing.js";
export type CodexLiveThreadReleaseParams = {
  client: CodexAppServerClient;
  abandonClient?: () => Promise<void>;
  lifecycleTiming: CodexThreadLifecycleTimingTracker;
  threadId: string;
  assertCurrent?: () => void;
  withCurrent?: (write: () => void) => Promise<void>;
  signal?: AbortSignal;
};
export async function abandonCodexLiveThreadRelease(
  options: CodexLiveThreadReleaseParams,
  cause?: unknown,
): Promise<never> {
  options.assertCurrent?.();
  await (options.abandonClient ?? (() => closeCodexStartupClientBestEffort(options.client)))();
  throw new CodexAppServerUnsafeSubscriptionError(
    `Codex retained thread subscription could not be released: ${options.threadId}`,
    cause !== undefined ? { cause } : undefined,
  );
}
export async function releaseCodexRetainedLiveThread(
  options: CodexLiveThreadReleaseParams,
): Promise<boolean> {
  try {
    return await options.lifecycleTiming.measure("retained-thread-unsubscribe", () =>
      releaseCodexAppServerLiveThread(
        options.client,
        options.threadId,
        options.assertCurrent,
        options.withCurrent,
      ),
    );
  } catch (error) {
    // An owner callback may already have retired the client; do not close it twice.
    if (error instanceof CodexAppServerUnsafeSubscriptionError) {
      throw error;
    }
    return await abandonCodexLiveThreadRelease(options, error);
  }
}
export async function releaseCodexConsumedLiveThread(
  options: CodexLiveThreadReleaseParams,
): Promise<void> {
  const released = await options.lifecycleTiming.measure("retained-thread-unsubscribe", () =>
    unsubscribeCodexThreadBestEffort(options.client, {
      threadId: options.threadId,
      timeoutMs: CODEX_APP_SERVER_UNSUBSCRIBE_TIMEOUT_MS,
      assertCurrent: options.assertCurrent,
      withCurrent: options.withCurrent,
    }),
  );
  if (released) {
    return;
  }
  return await abandonCodexLiveThreadRelease(options);
}
