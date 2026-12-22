import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import type { CodexAppServerClient } from "./client.js";
import { CodexAppServerScopedRequestRejectedError } from "./rpc-error.js";
import { codexThreadLifecycleAbortError } from "./thread-lifecycle-abort.js";
import type { CodexLiveThreadReleaseParams } from "./thread-lifecycle-release.js";
const CODEX_HANDOFF_RECHECK_MS = 1_000;

export async function confirmRetiredThreadUnloaded(
  options: CodexLiveThreadReleaseParams & { onHandoffCancelled?: () => void },
  client: CodexAppServerClient,
  signal: AbortSignal,
  unloadHint: Promise<void>,
  ownerExit: Promise<void>,
): Promise<void> {
  let wake: Promise<"hint" | "exit"> = unloadHint.then(() => "hint");
  while (!signal.aborted && !client.getCloseError()) {
    const response = await client
      .request(
        "thread/read",
        { threadId: options.threadId, includeTurns: false },
        { signal, assertCurrent: options.assertCurrent, withCurrent: options.withCurrent },
      )
      .catch((error: unknown) => {
        if (error instanceof CodexAppServerScopedRequestRejectedError) {
          options.onHandoffCancelled?.();
          throw error;
        }
        return undefined;
      });
    if (!response) {
      break;
    }
    if (response.thread.id !== options.threadId) {
      throw new Error("Codex returned another thread during retired-owner handoff");
    }
    if (response.thread.status?.type === "notLoaded") {
      return;
    }
    const reason = await raceWithTimeout(wake, CODEX_HANDOFF_RECHECK_MS, () => undefined, {
      signal,
      onAbort: (aborted) => {
        throw codexThreadLifecycleAbortError(aborted);
      },
    });
    if (reason === "exit") {
      return;
    }
    if (reason === "hint") {
      wake = ownerExit.then(() => "exit");
    }
  }
  return ownerExit;
}
