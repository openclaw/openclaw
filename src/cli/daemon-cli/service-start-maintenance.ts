import { setTimeout as delay } from "node:timers/promises";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import { createConfigReadError, isConfigReadFailure } from "../../config/io.invalid-config.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
import { readLocalMaintenancePid } from "../../infra/gateway-state-maintenance-holder.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import { assertStateDatabaseAccessAllowed } from "../../infra/gateway-state-owner.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { formatCliCommand } from "../command-format.js";
import { isJsonOutputModeActive } from "../json-output-mode.js";
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";

type StartupReadOptions = {
  json?: boolean;
  serviceEnv?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  remainingMs?: () => number | undefined;
};

/** Retry a refused state read after the managed Gateway releases its startup maintenance. */
export async function readServiceStartupState<T>(
  read: () => T | Promise<T>,
  action: "start" | "repair",
  snapshotOf?: (value: T) => ConfigFileSnapshot,
  options?: StartupReadOptions,
): Promise<T> {
  const readState = async () => {
    const result = await read();
    const snapshot = snapshotOf?.(result);
    // Plugin validation can retain the refusal on a failed snapshot rather than throw it.
    const cause =
      snapshot && !snapshot.valid && isConfigReadFailure(snapshot)
        ? createConfigReadError(snapshot).cause
        : undefined;
    if (cause instanceof StateDatabaseOfflineMaintenanceError) {
      throw cause;
    }
    return result;
  };
  try {
    return await readState();
  } catch (error) {
    if (error instanceof StateDatabaseOfflineMaintenanceError) {
      // An admitted read may itself return undefined (no Gateway owner).
      const result = await waitForServiceStartupMaintenance(
        error,
        action,
        async () => ({ value: await readState() }),
        options,
      );
      if (result !== undefined) {
        return result.value;
      }
    }
    throw error;
  }
}

/** Wait for a running Gateway to finish its startup migration before update Doctor begins. */
export async function waitForServiceRepairState(): Promise<void> {
  try {
    assertStateDatabaseAccessAllowed(resolveOpenClawStateSqlitePath());
  } catch (error) {
    if (error instanceof StateDatabaseOfflineMaintenanceError) {
      await waitForServiceStartupMaintenance(error, "repair");
    }
    // Other holds and read failures keep the command's normal admission and diagnostics.
  }
}

async function waitForServiceStartupMaintenance<T extends object>(
  held: InstanceType<typeof StateDatabaseOfflineMaintenanceError>,
  action: "start" | "repair",
  retryRead?: () => Promise<T>,
  options?: StartupReadOptions,
): Promise<T | undefined> {
  const holderPid = readLocalMaintenancePid(held);
  if (holderPid === undefined) {
    return undefined;
  }
  const ordinaryStart = resolveGatewayStartupTiming();
  const timing =
    action === "start"
      ? ordinaryStart
      : resolveGatewayStartupTiming(process.platform, {
          migrationLeaseMs: (await import("../../infra/startup-migration-checkpoint.js"))
            .STARTUP_MIGRATION_LEASE_TTL_MS,
        });
  const workSignal = getAsyncWorkSignal();
  const deadline = createGatewayRestartDeadline({
    timeoutMs: Math.min(timing.deadlineMs, options?.remainingMs?.() ?? Infinity),
    signal:
      workSignal && options?.signal
        ? AbortSignal.any([workSignal, options.signal])
        : (options?.signal ?? workSignal),
    timeoutError: new Error(
      `Timed out checking the Gateway service during startup maintenance. Run ${formatCliCommand("openclaw gateway status --deep")}.`,
    ),
  });
  try {
    const { resolveGatewayService } = await import("../../daemon/service.js");
    const runtime = await deadline.run(() =>
      resolveGatewayService().readRuntime(options?.serviceEnv ?? process.env, {
        timeoutMs: Math.min(ordinaryStart.deadlineMs, deadline.remainingMs()),
      }),
    );
    if (runtime.status !== "running" || runtime.pid !== holderPid) {
      return undefined;
    }
    for (;;) {
      deadline.signal.throwIfAborted();
      try {
        try {
          assertStateDatabaseAccessAllowed(held.databasePath);
        } catch (error) {
          if (!(error instanceof StateDatabaseAdmissionPendingError)) {
            throw error;
          }
          // Ordinary read admission owns transient schema leases.
        }
        // Normal validation owns its lifetime once admitted. If this read encounters
        // the next migration, the original deadline still bounds further waiting.
        return await retryRead?.();
      } catch (error) {
        if (
          !(error instanceof StateDatabaseOfflineMaintenanceError) ||
          readLocalMaintenancePid(error) !== holderPid ||
          error.databasePath !== held.databasePath
        ) {
          throw error;
        }
      }
      await deadline.read("startup maintenance", () =>
        delay(250, undefined, { signal: deadline.signal }),
      );
    }
  } catch (error) {
    // Only report still-starting after the native PID and the maintenance holder matched.
    if (action === "start" && deadline.expiredPhase === "startup maintenance") {
      const { createDaemonActionContext } = await import("./response.js");
      createDaemonActionContext({
        action: "start",
        json: options?.json ?? isJsonOutputModeActive(process.argv),
      }).fail(
        `Gateway service (pid ${holderPid}) is still preparing its state.`,
        [formatCliCommand("openclaw gateway status --deep")],
        "still-starting",
      );
    }
    throw error;
  } finally {
    deadline.dispose();
  }
}
