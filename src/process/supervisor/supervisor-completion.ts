import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { ROOT_EXIT_OUTPUT_GRACE_MS } from "./cancellation-policy.js";
import type { SpawnInput, SpawnProcessAdapter } from "./types.js";

export async function waitForExecRootCompletion(
  input: SpawnInput,
  adapter: SpawnProcessAdapter,
  isCancelled: () => boolean,
) {
  if (
    input.executionIntent !== "agent-tool" ||
    input.mode !== "child" ||
    process.platform === "win32" ||
    input.cleanupOwnership === "external"
  ) {
    return await adapter.wait();
  }
  const rootExit = createDeferredCore<Awaited<ReturnType<SpawnProcessAdapter["wait"]>>>();
  let timer: NodeJS.Timeout | undefined;
  adapter.onExit?.((code, signal) => {
    timer = setTimeout(
      () => {
        if (!isCancelled()) {
          rootExit.resolve({ code, signal });
        }
      },
      resolveTimeoutMs("process.root-exit-output-grace", ROOT_EXIT_OUTPUT_GRACE_MS),
    );
    timer.unref();
  });
  try {
    return await Promise.race([adapter.wait(), rootExit.promise]);
  } finally {
    clearTimeout(timer);
  }
}
