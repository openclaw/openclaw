import { setTimeout as delay } from "node:timers/promises";
import { readProcessAncestry } from "@openclaw/proc-safe/identity";
import { resolveGatewayStartupTiming } from "../../commands/gateway-startup-timing.js";
import { createConfigReadError, isConfigReadFailure } from "../../config/io.invalid-config.js";
import type { ConfigFileSnapshot } from "../../config/types.js";
import { getGatewayServiceInstallationContext } from "../../infra/gateway-service-installation-context.js";
import {
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "../../infra/gateway-state-owner-errors.js";
import { assertStateDatabaseAccessAllowed } from "../../infra/gateway-state-owner.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { isPidDefinitelyDead } from "../../shared/pid-alive.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { formatCliCommand } from "../command-format.js";
import { isJsonOutputModeActive } from "../json-output-mode.js";
import { createGatewayRestartDeadline } from "./restart-health-deadline.js";

type StartupReadAction = "start" | "repair" | "status";

type StartupReadOptions = {
  json?: boolean;
  serviceEnv?: NodeJS.ProcessEnv;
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
    (action === "start" && error instanceof StateDatabaseAdmissionPendingError)
  );
}

function inspectStartupHolder(
  refusal: StartupMaintenance,
  servicePid: number,
  previouslyManaged: boolean,
): "managed" | StartupMaintenance | undefined {
  let held = refusal;
  if (
    refusal instanceof StateDatabaseAdmissionPendingError &&
    refusal.holderPid !== undefined &&
    refusal.localHolder === undefined
  ) {
    try {
      assertStateDatabaseAccessAllowed(refusal.databasePath);
      return held;
    } catch (error) {
      if (!isStartupMaintenance(error, "start") || error.databasePath !== refusal.databasePath) {
        throw error;
      }
      held = error;
    }
  }
  if (!held.holderPid) {
    return previouslyManaged && held instanceof StateDatabaseAdmissionPendingError
      ? held
      : undefined;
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
        return held;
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

export async function readServiceStartupState<T>(
  read: () => T | Promise<T>,
  action: StartupReadAction,
  snapshotOf?: (value: T) => ConfigFileSnapshot,
  options?: StartupReadOptions,
): Promise<T> {
  let failedRead: { cause: StartupMaintenance; value: T } | undefined;
  const readState = async () => {
    failedRead = undefined;
    const result = await read();
    const snapshot = snapshotOf?.(result);
    const cause =
      snapshot && !snapshot.valid && isConfigReadFailure(snapshot)
        ? createConfigReadError(snapshot).cause
        : undefined;
    if (isStartupMaintenance(cause, action)) {
      if (cause instanceof StateDatabaseAdmissionPendingError) {
        failedRead = { cause, value: result };
      }
      throw cause;
    }
    return result;
  };
  const retry = async (error: unknown) => {
    if (isStartupMaintenance(error, action)) {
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
  };
  try {
    return await readState().catch(retry);
  } catch (error) {
    if (failedRead && failedRead.cause === error) {
      return failedRead.value;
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
  const context = action === "start" ? getGatewayServiceInstallationContext() : undefined;
  const now = performance.now();
  const freshDeadline = now + Math.min(timing.deadlineMs, options?.remainingMs?.() ?? Infinity);
  let previous = context?.start;
  if (
    previous &&
    previous.deadlineAt <= now &&
    held.holderPid !== previous.maintenancePid &&
    isPidDefinitelyDead(previous.maintenancePid)
  ) {
    previous = undefined;
  }
  const until = (deadlineAt: number) =>
    createGatewayRestartDeadline({
      timeoutMs: Math.max(0, deadlineAt - performance.now()),
      signal,
      timeoutError,
    });
  let deadline = until(Math.min(previous?.deadlineAt ?? Infinity, freshDeadline));
  let current: ReturnType<typeof inspectStartupHolder> = held;
  try {
    const { resolveGatewayService } = await import("../../daemon/service.js");
    const runtime = await deadline.run(() =>
      resolveGatewayService().readRuntime(options?.serviceEnv ?? process.env, {
        timeoutMs: Math.min(ordinaryStart.deadlineMs, deadline.remainingMs()),
      }),
    );
    if (runtime.status !== "running" || !runtime.pid) {
      return undefined;
    }
    current = inspectStartupHolder(held, runtime.pid, false);
    if (!current) {
      return undefined;
    }
    if (previous && previous.maintenancePid !== runtime.pid) {
      deadline.dispose();
      deadline = until(freshDeadline);
    }
    let verified = current === "managed";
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
        const result = await retryRead?.();
        if (context && verified) {
          context.start = { maintenancePid: runtime.pid, deadlineAt: deadline.deadlineMs };
        }
        return result;
      } catch (error) {
        if (!isStartupMaintenance(error, action) || error.databasePath !== held.databasePath) {
          throw error;
        }
        current = inspectStartupHolder(error, runtime.pid, verified);
        if (!current) {
          throw error;
        }
        verified ||= current === "managed";
      }
      await deadline.read("startup maintenance", () =>
        delay(250, undefined, { signal: deadline.signal }),
      );
    }
  } catch (error) {
    if (error === timeoutError && current instanceof StateDatabaseAdmissionPendingError) {
      throw current;
    }
    if (action === "start" && current === "managed" && error === timeoutError) {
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
