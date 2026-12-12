import { setTimeout as delay } from "node:timers/promises";
import { readProcessAncestry } from "@openclaw/proc-safe/identity";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import { createConfigReadError, isConfigReadFailure } from "../../config/io.invalid-config.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
import { assertServiceInspectionFallbackAllowed } from "../../daemon/service-inspection-error.js";
import { getGatewayServiceStartContext } from "../../infra/gateway-service-installation-context.js";
import {
  StateDatabaseAccessError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import { assertStateDatabaseAccessAllowed } from "../../infra/gateway-state-owner.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { formatCliCommand } from "../command-format.js";
import { isJsonOutputModeActive } from "../json-output-mode.js";
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";

type StartupReadAction = "start" | "repair" | "status";

type StartupReadOptions = {
  json?: boolean;
  signal?: AbortSignal;
  remainingMs?: () => number | undefined;
};

type StartupMaintenance = InstanceType<
  typeof StateDatabaseOfflineMaintenanceError | typeof StateDatabaseAdmissionPendingError
>;

function isStartupMaintenance(
  error: unknown,
  action: StartupReadAction,
): error is StartupMaintenance {
  return (
    error instanceof StateDatabaseOfflineMaintenanceError ||
    (action !== "repair" && error instanceof StateDatabaseAdmissionPendingError)
  );
}

function inspectStartupHolder(
  refusal: StartupMaintenance,
  servicePid: number,
  attributed: boolean,
): "managed" | "retry" | undefined {
  let held = refusal;
  if (
    refusal instanceof StateDatabaseAdmissionPendingError &&
    refusal.holderPid !== undefined &&
    refusal.localHolder === undefined
  ) {
    try {
      assertStateDatabaseAccessAllowed(refusal.databasePath);
      return "retry";
    } catch (error) {
      if (!isStartupMaintenance(error, "start") || error.databasePath !== refusal.databasePath) {
        throw error;
      }
      held = error;
    }
  }
  if (!held.holderPid) {
    return attributed && held instanceof StateDatabaseAdmissionPendingError ? "retry" : undefined;
  }
  if (!held.localHolder) {
    return undefined;
  }
  if (held.holderPid === servicePid) {
    return "managed";
  }
  if (held instanceof StateDatabaseAdmissionPendingError) {
    try {
      const ancestry = readProcessAncestry(held.holderPid, { throughPid: servicePid });
      if (ancestry === null) {
        return "retry";
      }
      if (ancestry.stoppedBy === "through-pid") {
        return "managed";
      }
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Retry a refused state read after the managed Gateway releases its startup maintenance. */
export async function readServiceStartupState<T>(
  read: () => T | Promise<T>,
  action: StartupReadAction,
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
    if (isStartupMaintenance(cause, action)) {
      throw cause;
    }
    return result;
  };
  try {
    return await readState();
  } catch (error) {
    if (isStartupMaintenance(error, action)) {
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
  held: StartupMaintenance,
  action: StartupReadAction,
  retryRead?: () => Promise<T>,
  options?: StartupReadOptions,
): Promise<T | undefined> {
  if (held.localHolder === false || !held.holderPid) {
    return undefined;
  }
  const ordinaryStart = resolveGatewayStartupTiming();
  const timing =
    action !== "repair"
      ? ordinaryStart
      : resolveGatewayStartupTiming(process.platform, {
          migrationLeaseMs: (await import("../../infra/startup-migration-checkpoint.js"))
            .STARTUP_MIGRATION_LEASE_TTL_MS,
        });
  const workSignal = getAsyncWorkSignal();
  const timeoutError = new Error(
    `Timed out checking the Gateway service during startup maintenance. Run ${formatCliCommand("openclaw gateway status --deep")}.`,
  );
  const signal =
    workSignal && options?.signal
      ? AbortSignal.any([workSignal, options.signal])
      : (options?.signal ?? workSignal);
  const remainingMs = options?.remainingMs?.() ?? timing.deadlineMs;
  let deadline = createGatewayRestartDeadline({
    timeoutMs: action === "status" ? remainingMs : Math.min(timing.deadlineMs, remainingMs),
    signal,
    timeoutError,
  });
  let attributed = false;
  try {
    const { resolveGatewayService } = await import("../../daemon/service.js");
    const runtime = await deadline
      .run(() =>
        resolveGatewayService().readRuntime(process.env, {
          timeoutMs: Math.min(ordinaryStart.deadlineMs, deadline.remainingMs()),
        }),
      )
      .catch((error: unknown) => {
        if (action !== "status") {
          throw error;
        }
        signal?.throwIfAborted();
        assertServiceInspectionFallbackAllowed(error);
        return undefined;
      });
    if (runtime?.status !== "running" || !runtime.pid) {
      return undefined;
    }
    const holder = inspectStartupHolder(held, runtime.pid, false);
    if (!holder) {
      return undefined;
    }
    const previous =
      action === "start" ? getGatewayServiceStartContext(runtime.pid)?.deadlineAt : undefined;
    if (previous !== undefined) {
      deadline.dispose();
      deadline = createGatewayRestartDeadline({
        timeoutMs: Math.max(0, Math.min(previous, deadline.deadlineMs) - performance.now()),
        signal,
        timeoutError,
      });
    }
    attributed = holder === "managed";
    for (;;) {
      deadline.signal.throwIfAborted();
      try {
        try {
          assertStateDatabaseAccessAllowed(held.databasePath);
        } catch (error) {
          if (action !== "repair" || !(error instanceof StateDatabaseAdmissionPendingError)) {
            throw error;
          }
        }
        // Normal validation owns its lifetime once admitted. If this read encounters
        // the next migration, the original deadline still bounds further waiting.
        const result = await retryRead?.();
        const start =
          action === "start" && attributed ? getGatewayServiceStartContext() : undefined;
        if (start) {
          start.maintenancePid = runtime.pid;
          start.deadlineAt = deadline.deadlineMs;
        }
        return result;
      } catch (error) {
        if (!isStartupMaintenance(error, action) || error.databasePath !== held.databasePath) {
          throw error;
        }
        const next = inspectStartupHolder(error, runtime.pid, attributed);
        if (!next) {
          throw error;
        }
        attributed ||= next === "managed";
      }
      await deadline.read("startup maintenance", () =>
        delay(250, undefined, { signal: deadline.signal }),
      );
    }
  } catch (error) {
    if (action === "status" && error === timeoutError) {
      if (!attributed) {
        return undefined;
      }
      throw new StateDatabaseAccessError("The Gateway is still starting. Try again in a moment.", {
        cause: error,
      });
    }
    if (action === "start" && attributed && error === timeoutError) {
      const { createDaemonActionContext } = await import("./response.js");
      createDaemonActionContext({
        action: "start",
        json: options?.json ?? isJsonOutputModeActive(process.argv),
      }).fail(
        "The Gateway is still starting.",
        [formatCliCommand("openclaw gateway status --deep")],
        "still-starting",
      );
    }
    throw error;
  } finally {
    deadline.dispose();
  }
}
