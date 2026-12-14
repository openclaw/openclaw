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

type StartupReadOptions = {
  json?: boolean;
  signal?: AbortSignal;
  remainingMs?: () => number | undefined;
};

export async function readServiceStartupState<T>(
  read: () => T | Promise<T>,
  action: "start" | "repair",
  snapshotOf?: (value: T) => ConfigFileSnapshot,
  options?: StartupReadOptions,
): Promise<T> {
  const readState = async () => {
    const result = await read();
    const snapshot = snapshotOf?.(result);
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

export async function waitForServiceRepairState(): Promise<void> {
  try {
    assertStateDatabaseAccessAllowed(resolveOpenClawStateSqlitePath());
  } catch (error) {
    if (error instanceof StateDatabaseOfflineMaintenanceError) {
      await waitForServiceStartupMaintenance(error, "repair");
    }
  }
}

async function waitForServiceStartupMaintenance<T extends object>(
  held: InstanceType<typeof StateDatabaseOfflineMaintenanceError>,
  action: "start" | "repair",
  retryRead?: () => Promise<T>,
  options?: StartupReadOptions,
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
        }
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
    if (action === "start" && deadline.expiredPhase === "startup maintenance") {
      const { createDaemonActionContext } = await import("./response.js");
      createDaemonActionContext({
        action: "start",
        json: options?.json ?? isJsonOutputModeActive(process.argv),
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
