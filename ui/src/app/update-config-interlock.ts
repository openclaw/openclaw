import type { RuntimeConfigCapability } from "../lib/config/runtime-config-capability.ts";
import type { ApplicationOverlays } from "./overlays-types.ts";

export function bindUpdateConfigWriteInterlock(
  overlays: Pick<ApplicationOverlays, "snapshot" | "subscribe" | "refreshUpdateStatus">,
  runtimeConfig: Pick<RuntimeConfigCapability, "setWritesSuspended">,
): () => void {
  const refreshAdmission = async () => {
    await overlays.refreshUpdateStatus("completion");
  };
  const sync = () => {
    const update = overlays.snapshot;
    runtimeConfig.setWritesSuspended(
      update.updateRunning || update.updateReconciliationPending,
      refreshAdmission,
    );
  };
  const stop = overlays.subscribe(sync);
  sync();
  return stop;
}
