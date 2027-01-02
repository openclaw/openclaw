import { getPreparedModelRuntimeStartupStatus } from "../../agents/prepared-model-runtime.startup-status.js";
import {
  getRecordedChildRuntimeViability,
  prepareChildRuntimeViability,
  type ChildRuntimeViability,
} from "../../infra/child-runtime-viability.js";
import { formatErrorMessage as formatError } from "../../infra/errors.js";
import { readGatewayMaintenanceWork } from "../../infra/gateway-active-work.js";
import { getGatewayRecentCrashes } from "../../infra/gateway-crash.js";
import { buildColdStartStatusSummary } from "../../status/empty-summary.js";
import { prepareStatusSummary, readStatusRuntimeFields } from "../../status/summary.js";
import type { HealthSummary } from "../health/types.js";
import { createGatewayServerActiveWorkInspectors } from "../server-active-work.js";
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

const unpublishedHealth: HealthSummary = {
  ok: true,
  ts: 0,
  durationMs: 0,
  channels: {},
  channelOrder: [],
  channelLabels: {},
  heartbeatSeconds: 0,
  agents: [],
  sessions: { path: "", count: 0, recent: [] },
};

export const healthHandlers: GatewayRequestHandlers = {
  health: async ({ respond, context, params, client, signal }) => {
    const { getHealthCache, refreshHealthSnapshot, logHealth } = context;
    const includeSensitive = client?.connect.scopes?.includes(ADMIN_SCOPE) ?? false;
    const liveFields = (viability: ChildRuntimeViability) => ({
      tlsRenewalValidFrom: context.getTlsRenewalValidFrom?.(),
      coreReady: context.getReadiness?.(viability, { coreOnly: true }).coreReady,
      modelRuntime: getPreparedModelRuntimeStartupStatus(),
      childRuntime: formatPublishedChildRuntime(viability, includeSensitive),
      recentCrashes: getGatewayRecentCrashes(),
    });
    const getSessionWarnings = async () => {
      if (params?.includeSessionMaintenanceWarnings !== true) {
        return undefined;
      }
      const cfg = context.getRuntimeConfig();
      if (cfg.session?.maintenance?.mode !== "warn") {
        return undefined;
      }
      const { readSessionMaintenanceWarnings } =
        await import("../../config/sessions/session-maintenance-warnings.js");
      return readSessionMaintenanceWarnings(cfg, signal);
    };
    if (params?.probe === true) {
      await respondUnavailableOnThrow(respond, async () => {
        const snap = await refreshHealthSnapshot({ probe: true, includeSensitive });
        const childRuntime = await prepareChildRuntimeViability();
        const sessionMaintenanceWarnings = await getSessionWarnings();
        respond(true, {
          ...snap,
          ...liveFields(childRuntime.publish()),
          ...(sessionMaintenanceWarnings?.length ? { sessionMaintenanceWarnings } : {}),
        });
      });
      return;
    }
    const sessionMaintenanceWarnings = await getSessionWarnings();
    const snapshot = getHealthCache();
    const { eventLoop: _sampledEventLoop, ...sample } = snapshot ?? unpublishedHealth;
    const eventLoop = context.getEventLoopHealth?.();
    const hotReloadStatus = context.getConfigReloaderHotReloadStatus?.();
    respond(
      true,
      {
        ...sample,
        ...(sessionMaintenanceWarnings?.length ? { sessionMaintenanceWarnings } : {}),
        ...liveFields(getRecordedChildRuntimeViability()),
        ...(eventLoop ? { eventLoop } : {}),
        ...(hotReloadStatus ? { configReload: { hotReloadStatus } } : {}),
      },
      undefined,
      snapshot ? { cached: true } : undefined,
    );
    if (shouldScheduleBackgroundHealthRefresh(refreshHealthSnapshot, Date.now())) {
      void refreshHealthSnapshot({ probe: false }).catch((err: unknown) =>
        logHealth.error(`background health refresh failed: ${formatError(err)}`),
      );
    }
  },
  status: async ({ respond, client, params, context }) => {
    const scopes = client?.connect.scopes ?? [];
    const includeSensitive = scopes.includes(ADMIN_SCOPE);
    const hostDesktopStatus = await context.hostDesktopService?.status();
    const cfg = context.getRuntimeConfig();
    const partial = async () => {
      const { describeAdmittedDatabaseStores } =
        await import("../../infra/database-engine/admitted-diagnostics.js");
      const stores = describeAdmittedDatabaseStores(cfg);
      const blocked = stores.find((store) => store.reader?.routing === "blocked");
      if (!blocked) {
        return undefined;
      }
      blocked.issues.push(
        "PostgreSQL reader unavailable. Sessions, heartbeat, channels and queued events could not be collected.",
      );
      const empty = buildColdStartStatusSummary();
      return {
        publish: () => ({
          summary: {
            ...empty,
            sessions: { ...empty.sessions, count: null },
            heartbeat: { ...empty.heartbeat, defaultAgentId: null },
            ...readStatusRuntimeFields(includeSensitive),
            hostDesktop: hostDesktopStatus,
            partial: true,
            channelSummary: null,
            queuedSystemEvents: null,
            databaseReader: blocked.reader,
            unavailable: ["sessions", "heartbeat", "channelSummary", "queuedSystemEvents"],
            ...(params.includeCliProjection === true
              ? {
                  databaseStores: includeSensitive
                    ? stores
                    : stores.map((store) => Object.assign({}, store, { path: null })),
                }
              : {}),
          },
        }),
      };
    };
    const collect = (blockedStore?: "state" | "agent") =>
      prepareStatusSummary({
        ...(blockedStore ? { blockedStore, config: cfg } : {}),
        includeSensitive,
        includeChannelSummary: params.includeChannelSummary !== false,
        includeCliProjection: params.includeCliProjection === true,
        sessionRowProjection: getSessionRowProjection(context),
        ...(hostDesktopStatus ? { hostDesktopStatus } : {}),
      });
    const { readConnection, readTimeoutMs } = cfg.database?.postgres ?? {};
    const splitEngines = readConnection
      ? (await import("../../infra/database-engine/registry.js")).resolveDatabaseFamilyEngines(cfg)
      : undefined;
    const pluginOnly =
      splitEngines && splitEngines.state !== "postgres" && splitEngines.agent !== "postgres";
    const known = async () => {
      if (!readConnection) {
        return undefined;
      }
      const { postgresReaderStatus, hasRecentReaderFailure, recheckPostgresReader } =
        await import("../../infra/database-engine/postgres-reader-status.js");
      const state = postgresReaderStatus();
      if (state.routing !== "blocked" || state.reason === "unprobed") {
        return undefined;
      }
      if (!hasRecentReaderFailure(readTimeoutMs)) {
        recheckPostgresReader();
      }
      if (pluginOnly) {
        return undefined;
      }
      const result = await partial();
      if (result && splitEngines && splitEngines.state !== splitEngines.agent) {
        const affected = splitEngines.state === "postgres" ? "state" : "agent";
        const mixed = await collect(affected);
        return {
          publish() {
            const { summary, missingRoute } = mixed.publish();
            const unavailable: string[] = [];
            if (affected === "agent") {
              unavailable.push("sessions");
            }
            if (affected === "state" || missingRoute) {
              unavailable.push("heartbeat");
            }
            if (affected === "state" && params.includeChannelSummary !== false) {
              unavailable.push("channelSummary");
            }
            return {
              summary: {
                ...summary,
                partial: true,
                databaseReader: state,
                unavailable,
                ...(affected === "agent"
                  ? { sessions: { ...summary.sessions, count: null, byAgent: [] } }
                  : {}),
                ...(unavailable.includes("heartbeat")
                  ? { heartbeat: { defaultAgentId: null, agents: [] } }
                  : {}),
                ...(unavailable.includes("channelSummary") ? { channelSummary: null } : {}),
              },
            };
          },
        };
      }
      return result;
    };
    const prepared =
      (await known()) ??
      (await collect().catch(async (error: unknown) => {
        if (
          readConnection &&
          error instanceof Error &&
          error.message.includes("PostgreSQL reader blocked:")
        ) {
          const degraded = await known();
          if (degraded) {
            return degraded;
          }
        }
        throw error;
      }));
    const workerPools = await readGatewayWorkerPoolFacts();
    const childRuntime = await prepareChildRuntimeViability();
    const status = prepared.publish().summary;
    const readerWarning = pluginOnly
      ? (
          await import("../../infra/database-engine/postgres-reader-status.js")
        ).postgresReaderStatus()
      : undefined;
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
        ...(readerWarning?.routing === "blocked" && readerWarning.reason !== "unprobed"
          ? { databaseReader: readerWarning }
          : {}),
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
