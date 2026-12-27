import { isMemoryPressureHigh } from "../../infra/host-memory.js";
import { getQueueSize } from "../../process/command-queue.js";
import { getActiveGatewayRootWorkCount } from "../../process/gateway-work-admission.js";
import { CommandLane } from "../../process/lanes.js";
import { scheduleGatewayIdleTask } from "../server-idle-task.js";
import type { GatewayComputerService } from "./computer-service.js";

type MaintenanceOptions = Pick<
  Parameters<typeof scheduleGatewayIdleTask>[0],
  "scheduler" | "delayMs" | "isClosing" | "isBusy" | "waitForReady" | "log"
> & { service: Pick<GatewayComputerService, "provisionDesktop"> };

export function scheduleMacGatewayMaintenance({ service, ...options }: MaintenanceOptions) {
  const releaseRetries = [30 * 60_000, 2 * 60 * 60_000];
  const downloadRetries = [30_000, 60_000];
  let delay = 30_000;
  let finished = false;
  return scheduleGatewayIdleTask({
    ...options,
    id: "maintenance:gateway-desktop",
    retryDelayMs: options.delayMs,
    repeatDelayMs: () => delay,
    isClosing: () => finished || options.isClosing(),
    isBusy: () =>
      options.isBusy() ||
      getQueueSize(CommandLane.Background) > 0 ||
      getQueueSize(CommandLane.RestartRecovery) > 0 ||
      getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0 ||
      isMemoryPressureHigh(),
    run: async (signal) => {
      const result = await service.provisionDesktop(signal);
      if (result === "retryRelease") {
        const next = releaseRetries.shift();
        if (next === undefined) {
          throw new Error("Retry desktop setup when the matching Mac release is available.");
        }
        delay = next;
      } else if (result === "retryDownload" || result === "retryMemory") {
        const next = downloadRetries.shift();
        if (next === undefined) {
          if (result === "retryMemory") {
            throw new Error("Free memory on the Gateway Mac and retry desktop setup.");
          }
          throw new Error("Check the Gateway Mac’s network connection and retry desktop setup.");
        }
        delay = next;
      } else {
        delay = 30_000;
        finished = result !== "retry";
      }
    },
    errorMessage: "Could not prepare the signed Gateway desktop helper",
  });
}
