import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import type { ChannelHealthMonitor } from "./channel-health-monitor.js";
import { startChannelHealthMonitor } from "./channel-health-monitor.js";
import { isChannelStartupSuppressedByEnvironment } from "./server-sidecar-startup-mode.js";

export function startGatewayChannelHealthMonitor(params: {
  channelManager: Parameters<typeof startChannelHealthMonitor>[0]["channelManager"];
  scheduler: GatewayScheduler;
}): ChannelHealthMonitor | null {
  if (isChannelStartupSuppressedByEnvironment()) {
    return null;
  }
  return startChannelHealthMonitor({
    scheduler: params.scheduler,
    channelManager: params.channelManager,
  });
}
