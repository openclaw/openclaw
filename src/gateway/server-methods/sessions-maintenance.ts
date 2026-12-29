import {
  ErrorCodes,
  errorShape,
  validateSessionsCleanupParams,
  validateSessionsStorageParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { runSessionsCleanup, serializeSessionCleanupResult } from "../../config/sessions.js";
import { getSessionColdStorageStatus } from "../../config/sessions/session-cold-storage-status.js";
import type { OpenClawConfig } from "../../config/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  getSessionColdStorageNextStart,
  getSessionColdStorageMaintenanceStatus,
  requestGatewaySessionColdStorageMaintenance,
} from "../session-cold-storage-maintenance.js";
import { emitSessionsChanged } from "./session-change-event.js";
import type { GatewayRequestHandlers } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

const maintenanceError = (error: unknown) =>
  errorShape(ErrorCodes.INVALID_REQUEST, formatErrorMessage(error));

async function readStorageWarnings(config: OpenClawConfig, signal?: AbortSignal) {
  const { readSessionMaintenanceWarnings } =
    await import("../../config/sessions/session-maintenance-warnings.js");
  return readSessionMaintenanceWarnings(config, signal);
}

type StorageInventory = {
  config: OpenClawConfig;
  agents?: Awaited<ReturnType<typeof getSessionColdStorageStatus>>;
  warnings?: Awaited<ReturnType<typeof readStorageWarnings>>;
};
const inventories = new WeakMap<() => OpenClawConfig, StorageInventory>();

async function readSessionStorageReport(
  getRuntimeConfig: () => OpenClawConfig,
  includeWarnings: boolean,
  signal?: AbortSignal,
) {
  const config = getRuntimeConfig();
  const previous = inventories.get(getRuntimeConfig);
  const inventory: StorageInventory = previous?.config === config ? previous : { config };
  inventories.set(getRuntimeConfig, inventory);
  const readWarnings = includeWarnings && config.session?.maintenance?.mode === "warn";
  const cached = () => ({
    agents: inventory.agents,
    warnings: readWarnings ? inventory.warnings : undefined,
  });
  if (getSessionColdStorageMaintenanceStatus(getRuntimeConfig).running) {
    return cached();
  }
  const nextStart = getSessionColdStorageNextStart(getRuntimeConfig);
  const pending = Promise.all([
    getSessionColdStorageStatus(config).then((agents) => (inventory.agents = agents)),
    readWarnings
      ? readStorageWarnings(config, signal).then((warnings) => (inventory.warnings = warnings))
      : undefined,
  ]).then(([agents, warnings]) => ({ agents, warnings }));
  if (!nextStart) {
    return pending;
  }
  const started = Promise.withResolvers<ReturnType<typeof cached>>();
  const usePrevious = () => started.resolve(cached());
  nextStart.addEventListener("abort", usePrevious, { once: true });
  try {
    return await Promise.race([pending, started.promise]);
  } finally {
    nextStart.removeEventListener("abort", usePrevious);
  }
}

function createSessionStorageHandler(
  method: "sessions.storage.status" | "sessions.storage.run",
): GatewayRequestHandlers[string] {
  return defineValidatedGatewayHandler(
    method,
    validateSessionsStorageParams,
    async ({
      respond,
      context,
      sessionMutationAuthorization,
      sessionMutationCommitGuard,
      signal,
      hasCurrentClientAuthority,
    }) => {
      const { agents, warnings } = await readSessionStorageReport(
        context.getRuntimeConfig,
        method === "sessions.storage.status",
        signal,
      );
      signal?.throwIfAborted();
      sessionMutationCommitGuard?.();
      sessionMutationAuthorization?.assertCurrent();
      if (hasCurrentClientAuthority?.() === false) {
        throw new Error("Chat history maintenance requester is no longer authorized");
      }
      if (method === "sessions.storage.run") {
        requestGatewaySessionColdStorageMaintenance(context.getRuntimeConfig);
      }
      respond(
        true,
        {
          agents: agents ?? [],
          ...(warnings?.length ? { sessionMaintenanceWarnings: warnings } : {}),
          maintenance: getSessionColdStorageMaintenanceStatus(context.getRuntimeConfig),
        },
        undefined,
      );
    },
    maintenanceError,
  );
}

export const sessionMaintenanceHandlers: GatewayRequestHandlers = {
  "sessions.storage.status": createSessionStorageHandler("sessions.storage.status"),
  "sessions.storage.run": createSessionStorageHandler("sessions.storage.run"),
  "sessions.cleanup": defineValidatedGatewayHandler(
    "sessions.cleanup",
    validateSessionsCleanupParams,
    async ({
      params,
      respond,
      context,
      signal,
      hasCurrentClientAuthority,
      sessionMutationAuthorization,
      sessionMutationCommitGuard,
    }) => {
      const assertCurrent = () => {
        signal?.throwIfAborted();
        sessionMutationAuthorization?.assertCurrent();
        if (hasCurrentClientAuthority?.() === false) {
          throw new Error("Session cleanup requester is no longer authorized");
        }
      };
      assertCurrent();
      const { mode, appliedSummaries, failure } = await runSessionsCleanup({
        cfg: context.getRuntimeConfig(),
        assertCurrent,
        commitGuard: sessionMutationCommitGuard,
        opts: params,
      });
      const result = serializeSessionCleanupResult({
        mode,
        dryRun: false,
        summaries: appliedSummaries,
        failure,
      });
      if (failure) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, failure.message, { details: result }),
        );
      } else {
        respond(true, result, undefined);
      }
      for (const summary of appliedSummaries) {
        emitSessionsChanged(context, { reason: "cleanup", sessionKey: undefined });
        if (summary.wouldMutate) {
          context.logGateway.debug(
            `sessions.cleanup applied ${summary.storePath}: ${summary.beforeCount} -> ${summary.afterCount}`,
          );
        }
      }
      if (failure?.lifecycleCommitted) {
        emitSessionsChanged(context, { reason: "cleanup", sessionKey: undefined });
      }
    },
    maintenanceError,
  ),
};
