import type { SessionsStorageStatusResult } from "../../packages/gateway-protocol/src/index.js";
import {
  resolveMaintenanceConfigFromInput,
  resolveSessionColdStorageConfig,
} from "../config/sessions/store-maintenance.js";
import { resolveStateDir } from "../config/state-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withPostgresStartup } from "../infra/database-engine/writer-operation.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { createHostIoPressureProbe } from "../infra/host-io-pressure.js";
import {
  isGatewayWorkAdmissionClosed,
  runWithGatewayDetachedWorkAdmission,
} from "../process/gateway-work-admission.js";

type MaintenanceStatus = SessionsStorageStatusResult["maintenance"];
type MaintenanceOwner = {
  run: (options?: { automatic: boolean }) => Promise<void>;
  status: () => MaintenanceStatus;
  nextStart: () => AbortSignal;
  stop: () => Promise<void>;
};
const owners = new WeakMap<() => OpenClawConfig, MaintenanceOwner>();

function hasTranscriptMaintenanceWork(config: OpenClawConfig): boolean {
  const maintenance = resolveMaintenanceConfigFromInput(config.session?.maintenance);
  return (
    resolveSessionColdStorageConfig(config.session?.maintenance).enabled ||
    (maintenance.mode === "enforce" && maintenance.resetArchiveRetentionMs != null)
  );
}

function idleStatus(): MaintenanceStatus {
  return {
    running: false,
    lastStartedAt: null,
    lastCompletedAt: null,
    lastError: null,
    archivedTranscripts: 0,
    externalizedTranscripts: 0,
  };
}

export function startSessionColdStorageMaintenance(params: {
  scheduler: GatewayScheduler;
  getRuntimeConfig: () => OpenClawConfig;
  onError: (message: string) => void;
}): MaintenanceOwner {
  const previousDrain = owners.get(params.getRuntimeConfig)?.stop();
  const scheduler = params.scheduler.scope();
  const hasIoPressure = createHostIoPressureProbe({ reservationRoot: resolveStateDir });
  let inFlight: Promise<void> | undefined;
  let nextStart = new AbortController();
  const status = idleStatus();
  const owner: MaintenanceOwner = {
    status: () => ({ ...status }),
    nextStart: () => nextStart.signal,
    run: (options) => {
      const config = params.getRuntimeConfig();
      if (scheduler.signal.aborted || !hasTranscriptMaintenanceWork(config)) {
        throw new Error("Chat history maintenance is disabled");
      }
      if (inFlight) {
        return inFlight;
      }
      const assertCurrent = () => {
        if (
          scheduler.signal.aborted ||
          owners.get(params.getRuntimeConfig) !== owner ||
          params.getRuntimeConfig() !== config ||
          isGatewayWorkAdmissionClosed()
        ) {
          throw new Error(
            "Chat history archival canceled because its runtime configuration changed or the Gateway is stopping",
          );
        }
      };
      status.running = true;
      nextStart.abort();
      nextStart = new AbortController();
      status.lastStartedAt = scheduler.now();
      status.lastError = null;
      status.archivedTranscripts = 0;
      status.externalizedTranscripts = 0;
      delete status.detachedSessions;
      inFlight = runWithGatewayDetachedWorkAdmission(
        () =>
          withPostgresStartup(async () => {
            await previousDrain;
            assertCurrent();
            const { runSessionColdStorageMaintenance } =
              await import("../config/sessions/session-cold-storage.js");
            const deferIdlePageReclamation =
              options?.automatic === true &&
              resolveSessionColdStorageConfig(config.session?.maintenance).enabled &&
              (await hasIoPressure());
            assertCurrent();
            const result = await runSessionColdStorageMaintenance({
              config,
              deferIdlePageReclamation,
              assertCurrent,
              signal: scheduler.signal,
              onProgress: (progress) => {
                status.archivedTranscripts = progress.archivedTranscripts;
                status.externalizedTranscripts = progress.externalizedTranscripts;
                if (progress.detachedSessions !== undefined) {
                  status.detachedSessions = progress.detachedSessions;
                }
              },
            });
            status.archivedTranscripts = result.archivedTranscripts;
            status.externalizedTranscripts = result.externalizedTranscripts;
            status.lastError = result.detachError ?? null;
            if (result.detachedSessions !== undefined) {
              status.detachedSessions = result.detachedSessions;
            }
          }),
        "runtime:session-cold-storage",
        scheduler.signal,
      )
        .catch((error: unknown) => {
          status.lastError = error instanceof Error ? error.message : String(error);
          throw error;
        })
        .finally(() => {
          status.running = false;
          status.lastCompletedAt = scheduler.now();
          inFlight = undefined;
        });
      return inFlight;
    },
    stop: async () => {
      await scheduler.stop();
      await inFlight?.catch(() => {});
      await previousDrain;
      if (owners.get(params.getRuntimeConfig) === owner) {
        owners.delete(params.getRuntimeConfig);
      }
    },
  };
  owners.set(params.getRuntimeConfig, owner);
  scheduler.schedule({
    id: "maintenance:session-cold-storage",
    delayMs: 0,
    everyMs: 60_000,
    phase: "maintenance",
    run: () => {
      if (
        inFlight ||
        isGatewayWorkAdmissionClosed() ||
        !hasTranscriptMaintenanceWork(params.getRuntimeConfig())
      ) {
        return undefined;
      }
      return owner
        .run({ automatic: true })
        .catch((error: unknown) => params.onError(String(error)));
    },
  });
  return owner;
}

export function getSessionColdStorageMaintenanceStatus(
  getRuntimeConfig: () => OpenClawConfig,
): MaintenanceStatus {
  return owners.get(getRuntimeConfig)?.status() ?? idleStatus();
}

export function getSessionColdStorageNextStart(getRuntimeConfig: () => OpenClawConfig) {
  return owners.get(getRuntimeConfig)?.nextStart();
}

export function requestGatewaySessionColdStorageMaintenance(
  getRuntimeConfig: () => OpenClawConfig,
): void {
  const owner = owners.get(getRuntimeConfig);
  if (!owner) {
    throw new Error("Chat history maintenance is not running; wait for Gateway startup to finish");
  }
  void owner.run().catch(() => {});
}
