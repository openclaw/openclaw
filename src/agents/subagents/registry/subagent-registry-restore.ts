import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  restoreSubagentRunsFromDisk,
} from "./subagent-registry-persistence.js";
import { restoreSubagentRunMetadata } from "./subagent-registry-restore-metadata.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

/** Hydration preserves task history; a restarted process never reconstructs child execution. */
export function createSubagentRegistryRestorer(config: {
  runs: Map<string, SubagentRunRecord>;
  ensureListener: () => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
}) {
  let loaded = false;
  let restored = false;
  let loadInFlight: Promise<void> | undefined;
  let restoreInFlight: Promise<void> | undefined;

  function join(
    current: Promise<void> | undefined,
    start: () => Promise<void>,
    settle: () => void,
  ): Promise<void> {
    if (current) {
      return current;
    }
    const operation = Promise.resolve().then(start);
    void operation.then(settle, (error: unknown) => {
      settle();
      config.warn("failed to restore subagent history", { error });
    });
    return operation;
  }

  function loadOnce(context = captureOpenClawStateWorkerContext()): Promise<void> {
    if (loaded) {
      return Promise.resolve();
    }
    loadInFlight = join(
      loadInFlight,
      async () => {
        const assertCurrent = () => assertSubagentRegistryWriteSourceCurrent(context);
        await restoreSubagentRunsFromDisk({
          runs: config.runs,
          mergeOnly: true,
          context,
          assertCurrent,
        });
        assertCurrent();
        loaded = true;
      },
      () => {
        loadInFlight = undefined;
      },
    );
    return loadInFlight;
  }

  function restoreOnce(
    throwOnError = false,
    context = captureOpenClawStateWorkerContext(),
  ): Promise<void> {
    if (restored) {
      return Promise.resolve();
    }
    restoreInFlight = join(
      restoreInFlight,
      async () => {
        const assertCurrent = () => assertSubagentRegistryWriteSourceCurrent(context);
        await loadOnce(context);
        await restoreSubagentRunMetadata(config.runs, context, assertCurrent);
        assertCurrent();
        restored = true;
      },
      () => {
        restoreInFlight = undefined;
      },
    );
    return throwOnError ? restoreInFlight : restoreInFlight.catch(() => {});
  }

  return {
    loadOnce,
    restoreOnce,
    activate(): Promise<void> {
      config.ensureListener();
      return restoreOnce(true);
    },
    isLoaded: () => loaded,
    reset() {
      loaded = false;
      restored = false;
    },
  };
}
