import { setImmediate as nextTurn } from "node:timers/promises";
import { applyRemoteModelCatalogUpdate } from "../agents/prepared-model-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import type { GatewayActiveWorkInspectors } from "../infra/gateway-active-work.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { createGatewayUpdateLifecycle } from "../infra/update-check-lifecycle.js";
import type { createGatewayUpdateCheck } from "../infra/update-startup-scheduler.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import { getAgentDatabaseStartupAdmission } from "../state/agent-database-startup.js";
import {
  canReadDetailedUpdateMetadata,
  GATEWAY_EVENT_UPDATE_AVAILABLE,
  projectUpdateAvailable,
  projectUpdateSchedule,
  supportsHostUpdateInstall,
  type GatewayUpdateAvailableEventPayload,
} from "./events.js";
import type { GatewayBroadcastToConnIdsFn } from "./server-broadcast-types.js";
import type { GatewayClient } from "./server-methods/shared-types.js";
import { measureStartup, type GatewayStartupTrace } from "./server-startup-trace.js";
import { startUpdateRunWatcher, wakeUpdateRunWatcher } from "./update-run-watcher.js";

export function createDeferredGatewayUpdateCheck(params: {
  scheduler: GatewayScheduler;
  startupTrace?: GatewayStartupTrace;
  getConfig: () => OpenClawConfig;
  getPluginRegistry: () => PluginRegistry | undefined;
  log: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
  };
  isNixMode: boolean;
  broadcastToConnIds: GatewayBroadcastToConnIdsFn;
  getClientConnIds: (filter?: (client: GatewayClient) => boolean) => ReadonlySet<string>;
  waitForPostReadyWork?: () => Promise<void>;
  isClosing?: () => boolean;
  activeWorkInspectors?: Partial<GatewayActiveWorkInspectors>;
}): { start: () => void; stop: () => Promise<void> } {
  const admissions = getAgentDatabaseStartupAdmission()?.pendingAdmissions;
  let stopped = false;
  let started = false;
  let runWatcher: ReturnType<typeof startUpdateRunWatcher> | undefined;
  let owner: ReturnType<typeof createGatewayUpdateCheck> | undefined;
  let ownerReady: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let latestUpdateAvailable: GatewayUpdateAvailableEventPayload["updateAvailable"] = null;
  let latestSchedule: GatewayUpdateAvailableEventPayload["schedule"];

  const broadcastUpdateAvailable = (payload: GatewayUpdateAvailableEventPayload) => {
    if (stopped || params.isClosing?.()) {
      return;
    }
    const detailedConnIds = new Set<string>();
    const legacyConnIds = new Set<string>();
    const publicConnIds = params.getClientConnIds(({ connect, connId }) => {
      if (!canReadDetailedUpdateMetadata(connect.role ?? "operator", connect.scopes ?? [])) {
        return true;
      }
      if (connId) {
        const legacy =
          payload.schedule?.install?.kind === "host" && !supportsHostUpdateInstall(connect.caps);
        (legacy ? legacyConnIds : detailedConnIds).add(connId);
      }
      return false;
    });
    params.broadcastToConnIds(GATEWAY_EVENT_UPDATE_AVAILABLE, payload, detailedConnIds, {
      dropIfSlow: true,
    });
    if (legacyConnIds.size && payload.schedule) {
      params.broadcastToConnIds(
        GATEWAY_EVENT_UPDATE_AVAILABLE,
        { ...payload, schedule: projectUpdateSchedule(payload.schedule) },
        legacyConnIds,
        { dropIfSlow: true },
      );
    }
    params.broadcastToConnIds(
      GATEWAY_EVENT_UPDATE_AVAILABLE,
      { updateAvailable: projectUpdateAvailable(payload.updateAvailable, false) ?? null },
      publicConnIds,
      { dropIfSlow: true },
    );
  };

  const lifecycle = createGatewayUpdateLifecycle(params.scheduler, {
    onUpdateAvailableChange: (updateAvailable) => {
      latestUpdateAvailable = updateAvailable;
      const payload: GatewayUpdateAvailableEventPayload = {
        updateAvailable,
        ...(latestSchedule ? { schedule: latestSchedule } : {}),
      };
      broadcastUpdateAvailable(payload);
    },
    onUpdateScheduleChange: (schedule) => {
      latestSchedule = schedule;
      const payload: GatewayUpdateAvailableEventPayload = {
        updateAvailable: latestUpdateAvailable,
        schedule,
      };
      broadcastUpdateAvailable(payload);
    },
  });

  const stopGatewayUpdateCheck = () => {
    stopped = true;
    return (stopPromise ??= (async () => {
      const cleanup = Promise.all([lifecycle.stop(), runWatcher?.stop(), owner?.stop()]);
      await ownerReady;
      await cleanup;
    })());
  };

  const start = () => {
    if (started || stopped) {
      return;
    }
    started = true;
    runWatcher = startUpdateRunWatcher({
      lifecycle,
      isClosing: params.isClosing,
      broadcast: (event, payload) =>
        params.broadcastToConnIds(event, payload, params.getClientConnIds()),
      log: params.log,
    });
    void (async () => {
      if (params.waitForPostReadyWork) {
        await params.waitForPostReadyWork();
        await nextTurn();
      }
      if (stopped || params.isClosing?.()) {
        return;
      }
      ownerReady = (async () => {
        try {
          owner = (await import("../infra/update-startup-scheduler.js")).createGatewayUpdateCheck({
            lifecycle,
            getConfig: params.getConfig,
            applyRemoteCatalogUpdate: async (signal) => {
              if (admissions) {
                await racePromiseWithAbortSignal(admissions, signal);
              }
              return withPluginRuntimeRegistryScope(params.getPluginRegistry(), () =>
                applyRemoteModelCatalogUpdate(params.getConfig, signal),
              );
            },
            onUpdateRunCreated: wakeUpdateRunWatcher,
            log: params.log,
            isNixMode: params.isNixMode,
            ...(params.activeWorkInspectors
              ? { activeWorkInspectors: params.activeWorkInspectors }
              : {}),
            onUpdateAvailableChange: lifecycle.onUpdateAvailableChange,
            onUpdateScheduleChange: lifecycle.onUpdateScheduleChange,
          });
        } catch (err) {
          if (!stopped) {
            params.log.warn(`gateway update check failed to initialize: ${String(err)}`);
          }
          return;
        }
        if (stopped || params.isClosing?.()) {
          await owner.stop();
        }
      })();
      await ownerReady;
      await nextTurn();
      if (!stopped && !params.isClosing?.()) {
        await runWithGatewayIndependentRootWorkAdmission(async () => {
          if (stopped || params.isClosing?.()) {
            return;
          }
          await measureStartup(params.startupTrace, "post-attach.update-check", () =>
            owner?.start(),
          );
        }, "startup:update-check");
      }
    })().catch((err: unknown) => {
      if (!stopped) {
        params.log.warn(`gateway update check readiness wait failed: ${String(err)}`);
      }
    });
  };

  return { start, stop: stopGatewayUpdateCheck };
}
