import type { AppliedConfigRefresh } from "./applied-refresh.ts";
import {
  patchConfig,
  type ConfigPatchBuildResult,
  type ConfigSubmissionObserver,
} from "./config-gateway-operations.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  type RuntimeConfigState,
} from "./config-state-model.ts";

export function createConfigPatchCoordinator(options: {
  state: RuntimeConfigState;
  dispatch: (task: (onSubmitted: ConfigSubmissionObserver) => Promise<boolean>) => Promise<boolean>;
  appliedRefresh: AppliedConfigRefresh;
  reconcileDraft: () => void;
  scheduleAutoSave: () => void;
}) {
  const { state } = options;
  // Recovery belongs to the rejected operation, not the unchanged whole-form
  // draft. The write owner clears it when that connection or intent is retired.
  let failedPatch: (() => ConfigPatchBuildResult) | null = null;
  const queue = (
    resolveOptions: () => ConfigPatchBuildResult,
    onFailureReported?: () => void,
  ): Promise<boolean> => {
    options.appliedRefresh.cancel();
    return options
      .dispatch(async (onSubmitted) => {
        // A drained autosave can start its own refresh while this patch waits.
        options.appliedRefresh.cancel();
        const client = state.client;
        const epoch = currentConfigConnectionEpoch(state);
        try {
          const resolved = resolveOptions();
          if ("error" in resolved) {
            state.lastError = resolved.error;
            state.configAutoSaveStatus = "error";
            failedPatch = resolveOptions;
            return false;
          }
          if (!client || !state.configSnapshot || resolved.options.canDispatch?.() === false) {
            return false;
          }
          const outcome = await patchConfig(state, resolved.options, onSubmitted);
          const patched = outcome === "saved";
          if (isCurrentConfigConnection(state, client, epoch)) {
            failedPatch = patched ? null : resolveOptions;
            if (patched) {
              options.reconcileDraft();
            } else if (outcome === "reported-failure") {
              onFailureReported?.();
            }
          }
          return patched;
        } finally {
          options.appliedRefresh.reconcile();
        }
      })
      .finally(options.scheduleAutoSave);
  };
  return {
    queue,
    get hasRetry() {
      return failedPatch !== null;
    },
    retry: (save: () => Promise<boolean>) => (failedPatch ? queue(failedPatch) : save()),
    clear: () => {
      failedPatch = null;
    },
  };
}
