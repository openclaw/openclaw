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
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";

/** Retry the original non-observing read, never the native service action or a reduced validation. */
export async function readServiceStartConfig<T>(
  read: () => Promise<T>,
  snapshotOf: (value: T) => ConfigFileSnapshot,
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
  if (!held.localHolder || !held.holderPid) {
    throw held;
  }
  const deadline = createGatewayRestartDeadline({
    timeoutMs: resolveGatewayStartupTiming().deadlineMs,
    signal: getAsyncWorkSignal(),
    timeoutError: new Error(
      `Gateway service (pid ${held.holderPid}) is still preparing its state. Retry gateway start after startup finishes.`,
    ),
  });
  try {
    const { resolveGatewayService } = await import("../../daemon/service.js");
    const runtime = await deadline.run(() =>
      resolveGatewayService().readRuntime(process.env, { timeoutMs: deadline.remainingMs() }),
    );
    if (runtime.status !== "running" || runtime.pid !== held.holderPid) {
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
          !error.localHolder ||
          error.holderPid !== held.holderPid
        ) {
          throw error;
        }
      }
      await delay(250, undefined, { signal: deadline.signal });
    }
  } finally {
    deadline.dispose();
  }
  return read();
}
