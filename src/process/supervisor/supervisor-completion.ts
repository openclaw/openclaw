import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { createChildProcessOutputRelease } from "../child-process.js";
import { ROOT_EXIT_OUTPUT_GRACE_MS } from "./cancellation-policy.js";
import type { SpawnInput, SpawnProcessAdapter } from "./types.js";

type RootExit = Awaited<ReturnType<SpawnProcessAdapter["wait"]>>;

export function createExecRootCompletion(
  input: SpawnInput,
  isCancelled: () => boolean,
  onRootExit: () => void,
) {
  if (
    input.executionIntent !== "agent-tool" ||
    input.mode !== "child" ||
    process.platform === "win32" ||
    input.cleanupOwnership === "external"
  ) {
    return {
      onOutput: () => {},
      wait: async (adapter: SpawnProcessAdapter) => await adapter.wait(),
    };
  }
  const drained = createDeferredCore<RootExit>();
  let rootExit: RootExit | undefined;
  const drain = createChildProcessOutputRelease(
    () => {
      if (rootExit && !isCancelled()) {
        drained.resolve(rootExit);
      }
    },
    resolveTimeoutMs("process.root-exit-output-grace", ROOT_EXIT_OUTPUT_GRACE_MS),
  );
  return {
    onOutput: drain.onData,
    wait: async (adapter: SpawnProcessAdapter) => {
      adapter.onExit?.((code, signal) => {
        rootExit = { code, signal };
        onRootExit();
        drain.onExit();
      });
      try {
        return await Promise.race([adapter.wait(), drained.promise]);
      } finally {
        drain.dispose();
      }
    },
  };
}
