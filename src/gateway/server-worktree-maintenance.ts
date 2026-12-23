import { formatWorktreeGcResult } from "../agents/worktrees/gc-result.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { getGatewayRestartDrainSignal } from "../process/gateway-work-admission.js";
import { startWorktreeMaintenance } from "./worktree-maintenance.js";

export function prepareGatewayWorktreeMaintenance(params: {
  scheduler: GatewayScheduler;
  getRuntimeConfig: () => OpenClawConfig;
  logHealth: { info: (message: string) => void; error: (message: string) => void };
}) {
  const maintenance = startWorktreeMaintenance({
    scheduler: params.scheduler,
    getRuntimeConfig: params.getRuntimeConfig,
    deferBackground: true,
    onComplete: (result) => {
      const message = formatWorktreeGcResult(result, "health");
      if (result.outcome === "partial") {
        params.logHealth.error(message);
      } else {
        params.logHealth.info(message);
      }
    },
    onBacklogGrowth: (message) => params.logHealth.error(message),
    onPressureWait: (message) => params.logHealth.error(message),
    onError: (message) => params.logHealth.error(`managed worktree cleanup failed: ${message}`),
  });
  const restartDrainSignal = getGatewayRestartDrainSignal();
  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    restartDrainSignal.removeEventListener("abort", onRestartDrain);
    return (stopPromise ??= maintenance.stop());
  };
  const onRestartDrain = () => {
    void stop().catch((error: unknown) => {
      params.logHealth.error(`managed worktree cleanup failed to stop: ${String(error)}`);
    });
  };
  restartDrainSignal.addEventListener("abort", onRestartDrain, { once: true });
  if (restartDrainSignal.aborted) {
    onRestartDrain();
  }
  return { startBackground: maintenance.startBackground, stop };
}
