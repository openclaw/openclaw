import { AsyncLocalStorage } from "node:async_hooks";
import type {
  UpdateAvailable,
  UpdateScheduleState,
} from "../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { computeNextRunAtMs } from "../cron/schedule.js";
import type { RemoteCatalogPublicationResult } from "../model-catalog/remote-overlay.js";
import {
  refreshRemoteModelCatalog,
  REMOTE_MODEL_CATALOG_TTL_MS,
  type RemoteModelCatalogRefreshTimingStage,
} from "../model-catalog/remote-refresh.js";
import { sessionChanges } from "../sessions/session-row-changes.js";
import { isTruthyEnvValue } from "./env.js";
import type { GatewayActiveWorkInspectors } from "./gateway-active-work.js";
import { isGatewayExternallySupervised } from "./gateway-supervision.js";
import { isMemoryPressureHigh } from "./host-memory.js";
import type { UpdateCheckLifecycle } from "./update-check-lifecycle.js";
import type { resolveStartupInstallStatus } from "./update-install-status.js";
import { getUpdateSchedule } from "./update-status-state.js";

export function createGatewayUpdateCheck(params: {
  lifecycle: UpdateCheckLifecycle;
  getConfig: () => OpenClawConfig;
  applyRemoteCatalogUpdate: (signal: AbortSignal) => Promise<RemoteCatalogPublicationResult>;
  log: { info: (msg: string, meta?: Record<string, unknown>) => void };
  isNixMode: boolean;
  onUpdateAvailableChange?: (updateAvailable: UpdateAvailable | null) => void;
  onUpdateScheduleChange?: (schedule: UpdateScheduleState) => void;
  onUpdateRunCreated?: () => void;
  activeWorkInspectors?: Partial<GatewayActiveWorkInspectors>;
}): {
  initialize: () => ReturnType<typeof resolveStartupInstallStatus>;
  start: () => void;
  stop: () => Promise<void>;
} {
  const { lifecycle } = params;
  let started = false;
  let stopConfigListener: (() => void) | undefined;
  const updatePolicy = () => JSON.stringify(params.getConfig().update ?? {});
  const catalogSource = () => JSON.stringify(params.getConfig().models?.catalogRefresh ?? {});
  let policy = updatePolicy();
  let source = catalogSource();
  const check = async () => {
    if (isMemoryPressureHigh()) {
      return 60_000;
    }
    let updateRuntime: typeof import("./update-startup.js") | undefined;
    try {
      updateRuntime = await import("./update-startup.js");
      await updateRuntime.runGatewayUpdateCheck(params, lifecycle);
    } catch (error) {
      // Discovery failures must not crash or retire the Gateway update loop.
      if (!lifecycle.signal.aborted) {
        params.log.info("update check failed; retrying at the next scheduled check", {
          error: String(error),
        });
      }
    }
    if (!updateRuntime) {
      return 60_000;
    }
    const cfg = params.getConfig();
    const interval = updateRuntime.resolveCheckIntervalMs(cfg, getUpdateSchedule()?.install?.kind);
    const expr =
      cfg.update?.auto?.enabled &&
      cfg.update?.checkOnStart !== false &&
      cfg.update?.channel !== "extended-stable" &&
      !isTruthyEnvValue(process.env.OPENCLAW_NO_AUTO_UPDATE) &&
      !isGatewayExternallySupervised()
        ? cfg.update.auto.schedule
        : undefined;
    if (!expr) {
      return interval;
    }
    const now = Date.now();
    const next = computeNextRunAtMs({ kind: "cron", expr }, now);
    return next === undefined ? interval : Math.min(interval, Math.max(1, next - now));
  };
  const checkRemoteCatalog = async () => {
    // Leave scarce cgroup memory to requests before allocating a new catalog generation.
    if (isMemoryPressureHigh()) {
      return 60_000;
    }
    let nextCheckInMs = REMOTE_MODEL_CATALOG_TTL_MS;
    const startedAt = performance.now();
    const phaseMs: Partial<Record<RemoteModelCatalogRefreshTimingStage, number>> = {};
    let status = "failed";
    let refreshMs: number | undefined;
    let reconciliationMs: number | undefined;
    try {
      const refreshStartedAt = performance.now();
      const result = await refreshRemoteModelCatalog({
        config: params.getConfig(),
        signal: lifecycle.signal,
        onTiming: ({ stage, durationMs }) => {
          phaseMs[stage] = (phaseMs[stage] ?? 0) + durationMs;
        },
      });
      refreshMs = performance.now() - refreshStartedAt;
      status = result.status;
      if (lifecycle.signal.aborted) {
        return REMOTE_MODEL_CATALOG_TTL_MS;
      }
      nextCheckInMs =
        result.status === "fresh" ? result.nextCheckInMs : REMOTE_MODEL_CATALOG_TTL_MS;
      if (result.status === "error") {
        params.log.info(
          "remote model catalog refresh failed; next check in 6 hours, or run openclaw models refresh",
          { error: result.error },
        );
      } else if (result.status !== "disabled") {
        const reconciliationStartedAt = performance.now();
        const state = await params.applyRemoteCatalogUpdate(lifecycle.signal).finally(() => {
          reconciliationMs = performance.now() - reconciliationStartedAt;
        });
        if (state === "published") {
          params.log.info("remote model catalog applied");
        } else if (state === "superseded") {
          params.log.info("remote model catalog check superseded; deferred to the next check");
        }
      }
    } catch (error) {
      if (!lifecycle.signal.aborted) {
        params.log.info("remote model catalog check failed", { error: String(error) });
      }
    } finally {
      if (status !== "disabled") {
        params.log.info("remote model catalog refresh timing", {
          status,
          totalMs: Math.round(performance.now() - startedAt),
          refreshMs: refreshMs === undefined ? undefined : Math.round(refreshMs),
          storeReadMs: phaseMs.storeRead === undefined ? undefined : Math.round(phaseMs.storeRead),
          fetchMs: phaseMs.fetch === undefined ? undefined : Math.round(phaseMs.fetch),
          downloadMs: phaseMs.download === undefined ? undefined : Math.round(phaseMs.download),
          parseMs: phaseMs.parse === undefined ? undefined : Math.round(phaseMs.parse),
          persistenceMs:
            phaseMs.persistence === undefined ? undefined : Math.round(phaseMs.persistence),
          reconciliationMs:
            reconciliationMs === undefined ? undefined : Math.round(reconciliationMs),
        });
      }
    }
    return nextCheckInMs;
  };
  return {
    initialize: lifecycle.initialize,
    stop: () => {
      stopConfigListener?.();
      return lifecycle.stop();
    },
    start: () => {
      if (started || lifecycle.signal.aborted) {
        return;
      }
      started = true;
      // Config publication already emits these notifications after installing the
      // live snapshot. Re-arm the existing owner, not a second polling scheduler.
      // Jobs keep their registrant's async context, and a notification runs inside the
      // publishing reload, whose plugin inventory retires when it ends. Re-arm as this owner.
      const asOwner = AsyncLocalStorage.snapshot();
      stopConfigListener = sessionChanges.subscribe((change) => {
        if (
          !("all" in change) ||
          typeof change.scope !== "string" ||
          !change.scope.startsWith("config") ||
          lifecycle.signal.aborted
        ) {
          return;
        }
        // A new catalog source applies now, not at the next 6-hour check.
        const nextSource = catalogSource();
        if (source !== nextSource) {
          source = nextSource;
          asOwner(() => lifecycle.schedule("update.remote-model-catalog", checkRemoteCatalog));
        }
        const nextPolicy = updatePolicy();
        if (policy === nextPolicy) {
          return;
        }
        policy = nextPolicy;
        if (lifecycle.campaign?.getState()?.state !== "applying") {
          lifecycle.campaign?.clear();
        }
        asOwner(() => lifecycle.schedule("update.check", check));
      });
      lifecycle.signal.addEventListener("abort", () => stopConfigListener?.(), { once: true });
      lifecycle.schedule("update.check", check);
      lifecycle.schedule("update.remote-model-catalog", checkRemoteCatalog);
    },
  };
}
