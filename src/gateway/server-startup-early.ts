import { setSessionMcpRuntimeScheduler } from "../agents/agent-bundle-mcp-manager-api.js";
import { isNixMode } from "../config/paths.js";
import type { GatewayTailscaleMode } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayActiveWorkInspectors } from "../infra/gateway-active-work.js";
import { getResourceProfile } from "../infra/gateway-resource-profile.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { createLazyPromise } from "../shared/lazy-promise.js";
import type { GatewayDiscovery } from "./server-discovery-runtime.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { measureStartup, type GatewayStartupTrace } from "./server-startup-trace.js";

type StartGatewayMaintenanceTimers =
  typeof import("./server-maintenance.js").startGatewayMaintenanceTimers;
type GatewayMaintenanceParams = Parameters<StartGatewayMaintenanceTimers>[0];

export async function startGatewayEarlyRuntime(params: {
  scheduler: GatewayScheduler;
  getCronStorePath: () => string;
  minimalTestGateway: boolean;
  isClosing: () => boolean;
  updateCanary?: boolean;
  cfgAtStart: OpenClawConfig;
  port: number;
  gatewayTls: { enabled: boolean; fingerprintSha256?: string };
  gatewayDirectReachable: boolean;
  tailscaleMode: GatewayTailscaleMode;
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  };
  logDiscovery: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  };
  nodeRegistry: Parameters<typeof import("../skills/runtime/remote.js").setSkillsRemoteRegistry>[0];
  swapDiscovery: (next: GatewayDiscovery | null) => GatewayDiscovery | null;
  pluginRegistry?: PluginRegistry;
  getPluginMetadataSnapshot: () => PluginMetadataSnapshot | undefined;
  broadcast: GatewayMaintenanceParams["broadcast"];
  maintenance: Omit<
    GatewayMaintenanceParams,
    | "resolveGatewayContext"
    | "scheduler"
    | "broadcast"
    | "getRuntimeConfig"
    | "activeWorkInspectors"
    | "isNixMode"
    | "runDeliveryQueueMediaGc"
  >;
  getRuntimeConfig: () => OpenClawConfig;
  startupTrace?: GatewayStartupTrace;
}) {
  await setSessionMcpRuntimeScheduler(params.scheduler);
  const startSideRuntimes = !params.minimalTestGateway && !params.updateCanary;
  const eagerSkills = startSideRuntimes && getResourceProfile() !== "lean";
  params.swapDiscovery(
    await measureStartup(params.startupTrace, "runtime.early.discovery", async () => {
      if (!startSideRuntimes) {
        return null;
      }
      const machineDisplayName = await measureStartup(
        params.startupTrace,
        "runtime.early.discovery.machine-name",
        async () => (await import("../infra/machine-name.js")).getMachineDisplayName(),
      );
      return await measureStartup(
        params.startupTrace,
        "runtime.early.discovery.start",
        async () => {
          const { startGatewayDiscovery } = await import("./server-discovery-runtime.js");
          return await startGatewayDiscovery({
            machineDisplayName,
            port: params.port,
            gatewayTls: params.gatewayTls.enabled ? params.gatewayTls : undefined,
            gatewayDirectReachable: params.gatewayDirectReachable,
            discovery: params.cfgAtStart.discovery,
            tailscaleMode: params.tailscaleMode,
            gatewayDiscoveryServices: params.pluginRegistry?.gatewayDiscoveryServices,
            logDiscovery: params.logDiscovery,
          });
        },
      );
    }),
  );
  if (startSideRuntimes) {
    const [{ primeRemoteSkillsCache, setSkillsRemoteRegistry }, { startCronMaintenance }] =
      await measureStartup(params.startupTrace, "runtime.early.lazy-runtime-imports", () =>
        Promise.all([import("../skills/runtime/remote.js"), import("../cron/maintenance.js")]),
      );
    setSkillsRemoteRegistry(params.nodeRegistry);
    void primeRemoteSkillsCache();
    if (!params.isClosing()) {
      startCronMaintenance(params.scheduler, params.getCronStorePath);
    }
  }

  const skillsChangeUnsub = !startSideRuntimes
    ? async () => {}
    : await measureStartup(params.startupTrace, "runtime.early.skills-listener", async () => {
        const skillsRuntimePromise = import("../skills/runtime/refresh.js");
        const remoteSkillsRuntimePromise = import("../skills/runtime/remote.js");
        const {
          closeSkillsWatchers,
          detachSkillsWatchers,
          prewarmSkillsDiscoveryWorker,
          registerSkillsChangeListener,
        } = await skillsRuntimePromise;
        const { refreshRemoteBinsForConnectedNodes } = await remoteSkillsRuntimePromise;
        const unregister = registerSkillsChangeListener((event) => {
          if (params.isClosing()) {
            return;
          }
          if (event.reason === "watch-available") {
            return;
          }
          if (event.reason === "remote-node") {
            params.broadcast("skills.changed", { reason: event.reason });
            return;
          }
          params.broadcast("skills.changed", { reason: event.reason });
          params.scheduler.schedule({
            id: "skills.remote-bin-refresh",
            delayMs: 30_000,
            run: async () => {
              if (params.isClosing()) {
                return;
              }
              try {
                await refreshRemoteBinsForConnectedNodes(params.getRuntimeConfig());
              } catch (error) {
                params.log.warn(
                  `failed to refresh remote bins after skills change: ${String(error)}`,
                );
              }
            },
          });
        });
        if (eagerSkills && !params.isClosing()) {
          void prewarmSkillsDiscoveryWorker().catch((error: unknown) => {
            if (!params.isClosing()) {
              params.log.warn(`failed to prewarm skills discovery: ${String(error)}`);
            }
          });
        }
        return async ({ exitAfterClose = false }: { exitAfterClose?: boolean } = {}) => {
          unregister();
          await (exitAfterClose ? detachSkillsWatchers() : closeSkillsWatchers());
        };
      });

  const discoverSkills = createLazyPromise(async () => {
    if (!startSideRuntimes || params.isClosing()) {
      return;
    }
    const { refreshSkillsDiscovery } = await import("../skills/runtime/refresh.js");
    if (!params.isClosing()) {
      await refreshSkillsDiscovery({
        config: params.getRuntimeConfig(),
        pluginMetadataSnapshot: params.getPluginMetadataSnapshot(),
      });
    }
  });
  const startSkillsDiscovery = () =>
    discoverSkills().catch((error: unknown) => {
      if (!params.isClosing()) {
        params.log.warn(`failed to refresh skills during startup: ${String(error)}`);
      }
    });

  const startMaintenance = async (
    activeWorkInspectors: Partial<GatewayActiveWorkInspectors>,
    resolveGatewayContext?: GatewayContextResolver,
  ) => {
    if (!startSideRuntimes || params.isClosing()) {
      return null;
    }
    return await measureStartup(params.startupTrace, "post-ready.maintenance", async () => {
      const { startGatewayMaintenanceTimers } = await import("./server-maintenance.js");
      await startSkillsDiscovery();
      if (params.isClosing()) {
        return null;
      }
      return withPluginRuntimeGatewayContextResolver(
        resolveGatewayContext,
        () =>
          startGatewayMaintenanceTimers({
            ...params.maintenance,
            resolveGatewayContext,
            scheduler: params.scheduler,
            broadcast: params.broadcast,
            activeWorkInspectors,
            isNixMode,
            getRuntimeConfig: params.getRuntimeConfig,
          }),
        { inheritRequestScope: false },
      );
    });
  };

  return {
    skillsChangeUnsub,
    startSkillsDiscovery: eagerSkills ? startSkillsDiscovery : undefined,
    startMaintenance,
  };
}
