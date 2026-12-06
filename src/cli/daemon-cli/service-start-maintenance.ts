import { setTimeout as delay } from "node:timers/promises";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import { createConfigReadError, isConfigReadFailure } from "../../config/io.invalid-config.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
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

/** Retry the original config read after the managed Gateway releases maintenance. */
export async function readServiceStartupConfig<T extends object>(
  read: () => Promise<T>,
  snapshotOf: (value: T) => ConfigFileSnapshot,
  action: "start" | "repair",
  json?: boolean,
): Promise<T> {
  const readConfig = async () => {
    const result = await read();
    const snapshot = snapshotOf(result);
    // Plugin validation can retain the refusal on a failed snapshot rather than throw it.
    const cause =
      !snapshot.valid && isConfigReadFailure(snapshot)
        ? createConfigReadError(snapshot).cause
        : undefined;
    if (cause instanceof StateDatabaseOfflineMaintenanceError) {
      throw cause;
    }
    return result;
  };
  try {
    return await readConfig();
  } catch (error) {
    if (error instanceof StateDatabaseOfflineMaintenanceError) {
      const result = await waitForServiceStartupMaintenance(error, action, readConfig, json);
      if (result !== undefined) {
        return result;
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
  json?: boolean,
): Promise<T | undefined> {
  if (!held.localHolder || !held.holderPid) {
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
  const deadline = createGatewayRestartDeadline({
    timeoutMs: timing.deadlineMs,
    signal: getAsyncWorkSignal(),
    timeoutError: new Error(
      `Timed out checking the Gateway service during startup maintenance. Run ${formatCliCommand("openclaw gateway status --deep")}.`,
    ),
  });
  try {
    const { resolveGatewayService } = await import("../../daemon/service.js");
    const runtime = await deadline.run(() =>
      resolveGatewayService().readRuntime(process.env, {
        timeoutMs: Math.min(ordinaryStart.deadlineMs, deadline.remainingMs()),
      }),
    );
    if (runtime.status !== "running" || runtime.pid !== held.holderPid) {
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
        // The same Gateway can reacquire maintenance between migrations. Keep the
        // actual read inside the wait, with the original PID and deadline.
        return await retryRead?.();
      } catch (error) {
        if (
          !(error instanceof StateDatabaseOfflineMaintenanceError) ||
          !error.localHolder ||
          error.holderPid !== held.holderPid ||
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
        json: json ?? isJsonOutputModeActive(process.argv),
      }).fail(
        `Gateway service (pid ${held.holderPid}) is still preparing its state.`,
        [formatCliCommand("openclaw gateway status --deep")],
        "still-starting",
      );
    }
    throw error;
  } finally {
    deadline.dispose();
  }
}
