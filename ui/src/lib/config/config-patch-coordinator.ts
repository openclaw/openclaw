import type { AppliedConfigRefresh } from "./applied-refresh.ts";
import { configIncludesPatch } from "./config-draft-replay.ts";
import {
  patchConfig,
  type ConfigPatchBuildResult,
  type ConfigSubmissionObserver,
} from "./config-gateway-operations.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  resolveEditableSnapshotConfig,
  type RuntimeConfigState,
} from "./config-state-model.ts";

export function createConfigPatchCoordinator(options: {
  state: RuntimeConfigState;
  dispatch: (task: (onSubmitted: ConfigSubmissionObserver) => Promise<boolean>) => Promise<boolean>;
  appliedRefresh: AppliedConfigRefresh;
  reconcileDraft: () => void;
  readAfterReconnect: () => Promise<void>;
  scheduleAutoSave: () => void;
}) {
  const { state } = options;
  let failedPatch: (() => ConfigPatchBuildResult) | null = null;
  const queue = (
    resolveOptions: () => ConfigPatchBuildResult,
    onFailureReported?: () => void,
  ): Promise<boolean> => {
    options.appliedRefresh.cancel();
    let confirmLost: (() => Promise<boolean>) | undefined;
    return options
      .dispatch(async (onSubmitted) => {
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
          if (outcome === "start-refusal-handled") {
            return false;
          }
          const patched = outcome === "saved";
          if (isCurrentConfigConnection(state, client, epoch)) {
            failedPatch = patched ? null : resolveOptions;
            if (patched) {
              options.reconcileDraft();
            } else if (outcome === "reported-failure") {
              onFailureReported?.();
            }
          } else {
            const patch: unknown = JSON.parse(JSON.stringify(resolved.options.raw));
            confirmLost = async () => {
              await options.readAfterReconnect();
              const config = resolveEditableSnapshotConfig(state.configSnapshot);
              return state.client === client && configIncludesPatch(config, patch);
            };
          }
          return patched;
        } finally {
          options.appliedRefresh.reconcile();
        }
      })
      .finally(options.scheduleAutoSave)
      .then((patched) => confirmLost?.() ?? patched);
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
