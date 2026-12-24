import { scheduleGatewayIdleTask } from "../server-idle-task.js";
import type { GatewayComputerService } from "./computer-service.js";

type MaintenanceOptions = Pick<
  Parameters<typeof scheduleGatewayIdleTask>[0],
  "scheduler" | "delayMs" | "isClosing" | "isBusy" | "waitForReady" | "log"
> & { service: Pick<GatewayComputerService, "provisionDesktop"> };

export function scheduleMacGatewayMaintenance({ service, ...options }: MaintenanceOptions) {
  let finished = false;
  return scheduleGatewayIdleTask({
    ...options,
    id: "maintenance:gateway-desktop",
    retryDelayMs: options.delayMs,
    repeatDelayMs: 30_000,
    isClosing: () => finished || options.isClosing(),
    run: async (signal) => {
      finished = (await service.provisionDesktop(signal)) !== "retry";
    },
    errorMessage: "Could not prepare the signed Gateway desktop helper",
  });
}
