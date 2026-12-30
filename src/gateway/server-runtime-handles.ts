import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ChannelHealthMonitor } from "./channel-health-monitor.js";
import type {
  GatewayDeferredChannelReload,
  GatewayHotReloadStatus,
} from "./config-reload-status.types.js";
import type { GatewayDiscovery } from "./server-discovery-runtime.js";
import type { GatewayMaintenanceHandles } from "./server-maintenance-lifecycle.js";
import {
  MEDIA_CLEANUP_STOP_TIMEOUT_MS,
  type MediaCleanupStopResult,
  waitForMediaCleanupDrains,
} from "./server-media-cleanup-lifecycle.js";
import {
  createGatewaySidecarStopOwner,
  type GatewaySidecarStopOwner,
} from "./server-sidecar-owners.js";

export type GatewayConfigReloaderHandle = {
  stop: () => Promise<void>;
  hotReloadStatus?: () => GatewayHotReloadStatus | undefined;
  getDeferredChannelReloads?: () => readonly GatewayDeferredChannelReload[];
  getCommittedRuntimeConfig?: () => import("../config/types.openclaw.js").OpenClawConfig;
  applyPluginLifecycleChange: import("../plugins/lifecycle.js").PluginLifecycleRuntimeApply;
  isConfigReloadSettled: () => boolean;
};

export type GatewayServerMutableState = {
  discovery: GatewayDiscovery | null;
  maintenance: GatewayMaintenanceHandles | null;
  stopMediaCleanup: () => Promise<MediaCleanupStopResult>;
  stopScheduledServices: () => Promise<void>;
  stopDeliveryRecovery: () => Promise<void>;
  stopGatewayUpdateCheck: () => Promise<void>;
  tailscaleCleanup: (() => Promise<void>) | null;
  readonly postReadySidecars: GatewaySidecarStopOwner;
  readonly gatewayLifetimeSidecars: GatewaySidecarStopOwner;
  skillsChangeUnsub: (options?: { exitAfterClose?: boolean }) => Promise<void>;
  channelHealthMonitor: ChannelHealthMonitor | null;
  configReloader: GatewayConfigReloaderHandle;
  reconcileAuditPolicy: ((config: OpenClawConfig) => void) | null;
  agentUnsub: (() => Promise<void> | void) | null;
  transcriptUnsub: (() => void) | null;
  lifecycleUnsub: (() => void) | null;
};

export function createGatewayServerMutableState(): GatewayServerMutableState {
  return {
    discovery: null,
    maintenance: null,
    stopMediaCleanup: () =>
      waitForMediaCleanupDrains({
        timeoutMs: resolveTimeoutMs(
          "gateway.server-media-cleanup-lifecycle.media-cleanup-stop",
          MEDIA_CLEANUP_STOP_TIMEOUT_MS,
        ),
      }),
    stopScheduledServices: async () => {},
    stopDeliveryRecovery: async () => {},
    stopGatewayUpdateCheck: async () => {},
    tailscaleCleanup: null,
    postReadySidecars: createGatewaySidecarStopOwner(),
    gatewayLifetimeSidecars: createGatewaySidecarStopOwner(),
    skillsChangeUnsub: async () => {},
    channelHealthMonitor: null,
    configReloader: {
      stop: async () => {},
      applyPluginLifecycleChange: async () => {
        throw new Error("Plugin lifecycle is unavailable before Gateway startup completes.");
      },
      isConfigReloadSettled: () => false,
    },
    reconcileAuditPolicy: null,
    agentUnsub: null,
    transcriptUnsub: null,
    lifecycleUnsub: null,
  };
}
