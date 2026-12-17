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
import { formatCliCommand } from "../command-format.js";
import { isJsonOutputModeActive } from "../json-output-mode.js";
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";

/** Retry the original non-observing read, never the native service action or a reduced validation. */
export async function readServiceStartConfig<T>(
  read: () => Promise<T>,
  snapshotOf: (value: T) => ConfigFileSnapshot,
  json?: boolean,
): Promise<T> {
  let held: InstanceType<typeof StateDatabaseOfflineMaintenanceError>;
  try {
    const result = await read();
    const snapshot = snapshotOf(result);
    // Plugin validation can retain the refusal on a failed snapshot rather than throw it.
    const cause =
      !snapshot.valid && isConfigReadFailure(snapshot)
        ? createConfigReadError(snapshot).cause
        : undefined;
    if (!(cause instanceof StateDatabaseOfflineMaintenanceError)) {
      return result;
    }
    held = cause;
  } catch (error) {
    if (!(error instanceof StateDatabaseOfflineMaintenanceError)) {
      throw error;
    }
    held = error;
  }
  const holderPid = readLocalMaintenancePid(held);
  if (holderPid === undefined) {
    throw held;
  }
  const deadline = createGatewayRestartDeadline({
    timeoutMs: resolveGatewayStartupTiming().deadlineMs,
    signal: getAsyncWorkSignal(),
    timeoutError: new Error(
      `Timed out checking the Gateway service during startup maintenance. Run ${formatCliCommand("openclaw gateway status --deep")}.`,
    ),
  });
  try {
    const { resolveGatewayService } = await import("../../daemon/service.js");
    const runtime = await deadline.run(() =>
      resolveGatewayService().readRuntime(process.env, { timeoutMs: deadline.remainingMs() }),
    );
    if (runtime.status !== "running" || runtime.pid !== holderPid) {
      throw held;
    }
    for (;;) {
      deadline.signal.throwIfAborted();
      try {
        assertStateDatabaseAccessAllowed(held.databasePath);
        break;
      } catch (error) {
        if (error instanceof StateDatabaseAdmissionPendingError) {
          break; // Ordinary read admission owns transient schema leases.
        }
        if (
          !(error instanceof StateDatabaseOfflineMaintenanceError) ||
          readLocalMaintenancePid(error) !== holderPid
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
    if (deadline.expiredPhase === "startup maintenance") {
      const { createDaemonActionContext } = await import("./response.js");
      createDaemonActionContext({
        action: "start",
        json: json ?? isJsonOutputModeActive(process.argv),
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
  return read();
}
