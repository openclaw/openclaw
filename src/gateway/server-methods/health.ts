import { getPreparedModelRuntimeStartupStatus } from "../../agents/prepared-model-runtime.startup-status.js";
import type { ChannelAccountSnapshot } from "../../channels/plugins/types.public.js";
import {
  prepareChildRuntimeViability,
  type ChildRuntimeViability,
} from "../../infra/child-runtime-viability.js";
import { formatErrorMessage as formatError } from "../../infra/errors.js";
import { readGatewayMaintenanceWork } from "../../infra/gateway-active-work.js";
import { getGatewayRecentCrashes } from "../../infra/gateway-crash.js";
import { settleCurrentReadPreparations } from "../../shared/current-read-authority.js";
import { prepareStatusSummary } from "../../status/summary.js";
import { buildContextEngineHealthSummary } from "../health/context-engine.js";
import { buildDeliveryQueueHealthSummary } from "../health/delivery-queue.js";
import type { ChannelHealthSummary, HealthSummary } from "../health/types.js";
import { createGatewayServerActiveWorkInspectors } from "../server-active-work.js";
import type { ChannelRuntimeSnapshot } from "../server-channel-runtime.types.js";
import { HEALTH_REFRESH_INTERVAL_MS } from "../server-constants.js";
import type { GatewayShutdownStatus } from "../server-public.js";
import { shouldScheduleBackgroundHealthRefresh } from "../server/health-refresh-admission.js";
import { readGatewayProcessVitals, readGatewayWorkerPoolFacts } from "../server/process-vitals.js";
import { readGatewayResourceDiagnostics } from "../server/resource-diagnostics.js";
import { getSessionRowProjection } from "../session-row-projection-access.js";
import { respondUnavailableOnThrow } from "./response.js";
import type { GatewayRequestHandlers } from "./types.js";

const ADMIN_SCOPE = "operator.admin";

function formatPublishedChildRuntime(viability: ChildRuntimeViability, includeSensitive: boolean) {
  return includeSensitive ? viability : { execPath: "[redacted]", available: viability.available };
}

function cachedLifecycleDiffersFromRuntime(
  cached: ChannelHealthSummary | undefined,
  runtime: ChannelAccountSnapshot,
): boolean {
  return (["running", "connected", "lifecycle"] as const).some(
    (key) => runtime[key] !== undefined && cached?.[key] !== runtime[key],
  );
}

function cachedHealthDiffersFromRuntime(
  cached: HealthSummary,
  runtime: ChannelRuntimeSnapshot,
): boolean {
  return (
    Object.entries(runtime.channels).some(
      ([channelId, snapshot]) =>
        snapshot && cachedLifecycleDiffersFromRuntime(cached.channels[channelId], snapshot),
    ) ||
    Object.entries(runtime.channelAccounts).some(([channelId, accounts]) => {
      if (!accounts) {
        return false;
      }
      const cachedAccounts = cached.channels[channelId]?.accounts;
      return Object.entries(accounts).some(
        ([accountId, snapshot]) =>
          snapshot && cachedLifecycleDiffersFromRuntime(cachedAccounts?.[accountId], snapshot),
      );
    })
  );
}

export const healthHandlers: GatewayRequestHandlers = {
  health: async ({ respond, context, params, client }) => {
    if (params?.livenessOnly === true && params?.probe !== true) {
      respond(true, { ok: true });
      return;
    }
    const { getHealthCache, refreshHealthSnapshot, logHealth } = context;
    const wantsProbe = params?.probe === true;
    const includeSensitive = client?.connect.scopes?.includes(ADMIN_SCOPE) ?? false;
    const now = Date.now();
    const cached = getHealthCache();
    let cachedDiffersFromRuntime = false;
    if (!wantsProbe && cached) {
      try {
        cachedDiffersFromRuntime = cachedHealthDiffersFromRuntime(
          cached,
          context.getRuntimeSnapshot(),
        );
      } catch {
        cachedDiffersFromRuntime = true;
      }
    }
    // Topology changes and clock rollback use ordinary cache expiry or an explicit probe.
    if (
      !wantsProbe &&
      cached &&
      !cachedDiffersFromRuntime &&
      now - cached.ts < HEALTH_REFRESH_INTERVAL_MS
    ) {
      const getEventLoopHealth = context.getEventLoopHealth;
      const configReloadHotReloadStatus = context.getConfigReloaderHotReloadStatus?.();
      const {
        contextEngines: _cachedContextEngines,
        deliveryQueues: _cachedDeliveryQueues,
        eventLoop: _cachedEventLoop,
        ...cachedState
      } = cached;
      // The queue owner reuses health facts until a write receipt or claim expiry invalidates them.
      const [deliveryQueues, contextEngines] = await settleCurrentReadPreparations([
        buildDeliveryQueueHealthSummary(),
        buildContextEngineHealthSummary(),
      ] as const);
      const childRuntime = await prepareChildRuntimeViability();
      const viability = childRuntime.publish();
      // A reset sampler has no current window; never revive the cached reading.
      const eventLoop = getEventLoopHealth?.();
      respond(
        true,
        {
          ...cachedState,
          tlsRenewalValidFrom: context.getTlsRenewalValidFrom?.(),
          // Readiness follows live admission, never the health snapshot's refresh cadence.
          coreReady: context.getReadiness?.(viability).coreReady,
          modelRuntime: getPreparedModelRuntimeStartupStatus(),
          ...(eventLoop ? { eventLoop } : {}),
          ...(contextEngines ? { contextEngines } : {}),
          ...(deliveryQueues ? { deliveryQueues } : {}),
          ...(configReloadHotReloadStatus
            ? { configReload: { hotReloadStatus: configReloadHotReloadStatus } }
            : {}),
          // Live check. The cache must not keep a path that disappeared after it was stored.
          childRuntime: formatPublishedChildRuntime(
            viability,
            client?.connect.scopes?.includes(ADMIN_SCOPE) ?? false,
          ),
          recentCrashes: getGatewayRecentCrashes(),
        },
        undefined,
        { cached: true },
      );
      if (shouldScheduleBackgroundHealthRefresh(refreshHealthSnapshot, now)) {
        void refreshHealthSnapshot({ probe: false, includeSensitive }).catch((err: unknown) =>
          logHealth.error(`background health refresh failed: ${formatError(err)}`),
        );
      }
      return;
    }
    await respondUnavailableOnThrow(respond, async () => {
      const snap = await refreshHealthSnapshot({ probe: wantsProbe, includeSensitive });
      const childRuntime = await prepareChildRuntimeViability();
      const viability = childRuntime.publish();
      respond(
        true,
        {
          ...snap,
          tlsRenewalValidFrom: context.getTlsRenewalValidFrom?.(),
          coreReady: context.getReadiness?.(viability).coreReady,
          modelRuntime: getPreparedModelRuntimeStartupStatus(),
          childRuntime: formatPublishedChildRuntime(
            viability,
            client?.connect.scopes?.includes(ADMIN_SCOPE) ?? false,
          ),
          recentCrashes: getGatewayRecentCrashes(),
        },
        undefined,
      );
    });
  },
  status: async ({ respond, client, params, context }) => {
    const scopes = client?.connect.scopes ?? [];
    const includeSensitive = scopes.includes(ADMIN_SCOPE);
    const hostDesktopStatus = await context.hostDesktopService?.status();
    const prepared = await prepareStatusSummary({
      includeSensitive,
      includeChannelSummary: params.includeChannelSummary !== false,
      includeCliProjection: params.includeCliProjection === true,
      sessionRowProjection: getSessionRowProjection(context),
      ...(hostDesktopStatus ? { hostDesktopStatus } : {}),
    });
    const workerPools = await readGatewayWorkerPoolFacts();
    const childRuntime = await prepareChildRuntimeViability();
    const status = prepared.publish().summary;
    const shutdownBudget = context.hostLifecycle?.getShutdownBudget?.();
    const activeWork = shutdownBudget
      ? readGatewayMaintenanceWork(createGatewayServerActiveWorkInspectors(context))
      : undefined;
    const shutdownStatus: GatewayShutdownStatus | undefined =
      shutdownBudget && activeWork
        ? {
            ...shutdownBudget,
            activeWork: activeWork.counts,
            writeCustody: activeWork.writeCustody,
          }
        : undefined;
    respond(
      true,
      {
        ...status,
        tlsRenewalValidFrom: context.getTlsRenewalValidFrom?.(),
        modelRuntime: getPreparedModelRuntimeStartupStatus(),
        ...readGatewayProcessVitals(context.getEventLoopHealth),
        workerPools,
        resources: readGatewayResourceDiagnostics(),
        pid: process.pid,
        shutdownBudget: shutdownStatus,
        childRuntime: formatPublishedChildRuntime(
          childRuntime.publish(),
          client?.connect.scopes?.includes(ADMIN_SCOPE) ?? false,
        ),
        recentCrashes: getGatewayRecentCrashes(),
        pluginReload: context.getPluginReloadStatus?.(),
      },
      undefined,
    );
  },
};
