import { setImmediate as nextTurn } from "node:timers/promises";
import { applyRemoteModelCatalogUpdate } from "../agents/prepared-model-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayActiveWorkInspectors } from "../infra/gateway-active-work.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { createGatewayUpdateLifecycle } from "../infra/update-check-lifecycle.js";
import type { createGatewayUpdateCheck } from "../infra/update-startup-scheduler.js";
import type { PluginRegistry } from "../plugins/registry.js";
import { withPluginRuntimeRegistryScope } from "../plugins/runtime/gateway-request-scope.js";
import { runWithGatewayIndependentRootWorkAdmission } from "../process/gateway-work-admission.js";
import {
  canReadDetailedUpdateMetadata,
  GATEWAY_EVENT_UPDATE_AVAILABLE,
  projectUpdateAvailable,
  projectUpdateSchedule,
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
  /** Catalog republication borrows unchanged plugin instances from this live Gateway registry. */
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
    const detailedConnIds = params.getClientConnIds((client) =>
      canReadDetailedUpdateMetadata(client.connect.role ?? "operator", client.connect.scopes ?? []),
    );
    const legacyConnIds = new Set(params.getClientConnIds());
    for (const connId of detailedConnIds) {
      legacyConnIds.delete(connId);
    }
    const legacy = projectUpdateSchedule(payload.schedule);
    const isHost = (client: GatewayClient) =>
      Boolean(client.connId && detailedConnIds.has(client.connId)) &&
      projectUpdateSchedule(payload.schedule, client.connect.caps) === payload.schedule;
    const hostIds = legacy === payload.schedule ? detailedConnIds : params.getClientConnIds(isHost);
    params.broadcastToConnIds(GATEWAY_EVENT_UPDATE_AVAILABLE, payload, hostIds, {
      dropIfSlow: true,
    });
    if (legacy !== payload.schedule) {
      const plain = new Set([...detailedConnIds].filter((id) => !hostIds.has(id)));
      const next = { ...payload, schedule: legacy };
      params.broadcastToConnIds(GATEWAY_EVENT_UPDATE_AVAILABLE, next, plain, { dropIfSlow: true });
    }
    params.broadcastToConnIds(
      GATEWAY_EVENT_UPDATE_AVAILABLE,
      { updateAvailable: projectUpdateAvailable(payload.updateAvailable, false) ?? null },
      legacyConnIds,
      { dropIfSlow: true },
    );
  };

  // Early RPC discovery shares the same cancellation and publication owner,
  // even before the post-ready background factory has been admitted.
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
      // Fence immediately; a lazy factory that finishes later stops its own
      // owner below. Never join the post-ready barrier during failed startup.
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
            applyRemoteCatalogUpdate: (signal) =>
              withPluginRuntimeRegistryScope(params.getPluginRegistry(), () =>
                applyRemoteModelCatalogUpdate(params.getConfig, signal),
              ),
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
