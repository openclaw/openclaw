import { t } from "../../i18n/index.ts";
import { discardConfigFormValue } from "./config-draft-model.ts";
import type { ConfigFieldFailureReporter } from "./config-gateway-operations.ts";
import {
  currentConfigConnectionEpoch,
  isCurrentConfigConnection,
  type RuntimeConfigState,
} from "./config-state-model.ts";

export function createConfigFieldDiscard(options: {
  state: RuntimeConfigState;
  serialize: (task: () => Promise<boolean>) => Promise<boolean>;
  readSnapshot: () => Promise<boolean>;
  hasUnacknowledgedDraftWrite: () => boolean;
  holdAutoSave: () => (resume: boolean) => void;
  isDisposed: () => boolean;
  publish: () => void;
  reconcileDraft: () => void;
}) {
  const { state } = options;
  const pending = new Set<{ path: Array<string | number>; current: boolean }>();
  return {
    invalidate: (path?: Array<string | number>) => {
      for (const intent of pending) {
        if (
          !path ||
          path
            .slice(0, Math.min(path.length, intent.path.length))
            .every((part, index) => part === intent.path[index])
        ) {
          intent.current = false;
        }
      }
    },
    discard: async (
      path: Array<string | number>,
      reportFailure?: ConfigFieldFailureReporter,
    ): Promise<boolean> => {
      const client = state.client;
      const epoch = currentConfigConnectionEpoch(state);
      if (!client || !state.connected || state.configFormMode !== "form") {
        return false;
      }
      const intent = { path: [...path], current: true };
      pending.add(intent);
      const release = options.holdAutoSave();
      let discarded = false;
      const current = () =>
        intent.current && !options.isDisposed() && isCurrentConfigConnection(state, client, epoch);
      try {
        discarded = await options.serialize(async () => {
          if (!current()) {
            return false;
          }
          const loaded = await options.readSnapshot();
          if (!current()) {
            return false;
          }
          if (!loaded) {
            reportFailure?.("shared");
            return false;
          }
          if (state.configRecoveryError !== null) {
            reportFailure?.("shared");
            return false;
          }
          if (options.hasUnacknowledgedDraftWrite()) {
            if (state.configAutoSaveStatus === "unconfirmed" && reportFailure?.("unconfirmed")) {
              return false;
            }
            state.lastError = t("configView.discardUnconfirmed");
            state.configAutoSaveStatus = "error";
            reportFailure?.("shared");
            return false;
          }
          // The fresh snapshot includes confirmed writes; removing only the
          // canceled intent must never restore a pre-ack reference over them.
          return discardConfigFormValue(state, intent.path);
        });
        return discarded;
      } finally {
        pending.delete(intent);
        options.reconcileDraft();
        release(discarded);
        options.publish();
      }
    },
  };
}
