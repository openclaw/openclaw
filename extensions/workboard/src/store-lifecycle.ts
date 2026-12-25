import type { OpenClawPluginApi } from "../api.js";
import type { WorkboardStore } from "./store.js";

export function registerWorkboardStoreLifecycle(
  api: OpenClawPluginApi,
  store: WorkboardStore,
  stopServices?: () => void | Promise<void>,
): void {
  const dispose = async () => {
    store.cancelPendingAdmission?.();
    await stopServices?.();
    await store.close();
  };
  api.lifecycle.registerRuntimeLifecycle({
    id: "workboard-sqlite-store",
    dispose,
    cleanup: ({ reason, sessionKey, runId }) => {
      if (
        sessionKey === undefined &&
        runId === undefined &&
        (reason === "disable" || reason === "restart")
      ) {
        return dispose();
      }
      return undefined;
    },
  });
}
