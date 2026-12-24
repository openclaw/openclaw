import { scheduleGatewayIdleTask } from "../server-idle-task.js";
import type { GatewayComputerService } from "./computer-service.js";

type MaintenanceOptions = Pick<
  Parameters<typeof scheduleGatewayIdleTask>[0],
  "scheduler" | "delayMs" | "isClosing" | "isBusy" | "waitForReady" | "log"
> & { service: Pick<GatewayComputerService, "provisionDesktop"> };

export function scheduleMacGatewayMaintenance({ service, ...options }: MaintenanceOptions) {
  const downloadRetries = [30_000, 60_000];
  let delay = 30_000;
  let finished = false;
  return scheduleGatewayIdleTask({
    ...options,
    id: "maintenance:gateway-desktop",
    retryDelayMs: options.delayMs,
    repeatDelayMs: () => delay,
    isClosing: () => finished || options.isClosing(),
    run: async (signal) => {
      const result = await service.provisionDesktop(signal);
      if (result === "retryDownload") {
        const next = downloadRetries.shift();
        if (next === undefined) {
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
