import { formatRecoveryCommand } from "../cli/command-format.js";
import { getSelectedCliProfile } from "../cli/profile.js";
import { SqliteSnapshotCleanupError } from "../infra/sqlite-lifecycle-errors.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { DoctorUnreadableStateDatabaseError } from "../infra/state-repair-message.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { createUpdateFailureFact } from "../infra/update-failure-facts.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { OpenClawAgentDatabaseLeaseActiveError } from "../state/openclaw-agent-db-lease.js";
import { openDoctorStateSchemaReadAdmission } from "../state/openclaw-state-db-doctor-schema.js";
import { sleep } from "../utils/sleep.js";
import {
  DOCTOR_MAINTENANCE_WAIT_PROGRESS_INTERVAL_MS,
  formatDoctorWaitSeconds,
  resolveDoctorMaintenanceWaitDeadlineMs,
} from "./doctor-maintenance-foreground.js";

function createDoctorAgentLeaseRefusal(
  env: NodeJS.ProcessEnv,
  {
    cause,
    detail = "An agent database is in use.",
    ownerPids = [],
  }: {
    cause?: unknown;
    detail?: string;
    ownerPids?: readonly number[];
  } = {},
): DoctorMaintenanceRefusalError {
  const retry = formatRecoveryCommand("openclaw doctor --fix", {
    ...env,
    OPENCLAW_PROFILE: getSelectedCliProfile(),
  });
  const message = `Doctor could not enter maintenance. ${detail} Stop the Gateway and other OpenClaw processes or reboot, then rerun ${retry}.`;
  const holders = ownerPids.length
    ? ` Observed lease holder PID${ownerPids.length === 1 ? "" : "s"} ${ownerPids.slice(0, 3).join(", ")}${ownerPids.length > 3 ? ", ..." : "."}`
    : "";
  return new DoctorMaintenanceRefusalError(
    `${message}${holders}`,
    { kind: "deferred", reason: "agent-database-in-use" },
    {
      cause,
      failureFacts: [
        createUpdateFailureFact(
          { check: "doctor", code: "agent-database-lease-active", message },
          env,
        ),
      ],
    },
  );
}

export async function preflightExternalDoctorAgentLease(
  env: NodeJS.ProcessEnv,
  updateRepair: boolean,
  signal = resolveSqliteInspectionSignal(),
): Promise<void> {
  const { readActiveOpenClawAgentDatabaseLeasesReadOnly } =
    await import("../state/openclaw-agent-db-lease-inspection.js");
  let ownerPids: number[] = [];
  try {
    ownerPids = [
      ...new Set(
        (
          await readActiveOpenClawAgentDatabaseLeasesReadOnly(
            { env },
            openDoctorStateSchemaReadAdmission,
            signal,
          )
        ).map((lease) => lease.owner_pid),
      ),
    ];
  } catch (error) {
    if (error instanceof SqliteSnapshotCleanupError || hasCommandProcessCleanupError(error)) {
      throw error;
    }
    signal?.throwIfAborted();
  }
  if (ownerPids.length === 0) {
    return;
  }
  if (updateRepair) {
    const { readActiveGatewayLockIdentity } = await import("../infra/gateway-lock.js");
    const gateway = await readActiveGatewayLockIdentity({ env, requireInspection: true }).catch(
      (error: unknown) => {
        if (hasCommandProcessCleanupError(error)) {
          throw error;
        }
        return "unknown" as const;
      },
    );
    if (gateway === undefined) {
      return;
    }
  }
  throw createDoctorAgentLeaseRefusal(env, { ownerPids });
}

export async function assertDoctorAgentLeaseAdmission(
  env: NodeJS.ProcessEnv,
  signal = resolveSqliteInspectionSignal(),
): Promise<void> {
  const { assertNoOpenClawAgentDatabaseLeasesReadOnly } =
    await import("../state/openclaw-agent-db-lease-inspection.js");
  try {
    await assertNoOpenClawAgentDatabaseLeasesReadOnly(
      { env },
      openDoctorStateSchemaReadAdmission,
      signal,
    );
  } catch (error) {
    if (error instanceof SqliteSnapshotCleanupError || hasCommandProcessCleanupError(error)) {
      throw error;
    }
    signal?.throwIfAborted();
    if (error instanceof OpenClawAgentDatabaseLeaseActiveError) {
      throw createDoctorAgentLeaseRefusal(env, { cause: error, ownerPids: error.ownerPids });
    }
    const { preflightOpenClawDatabaseSchemas, getOpenClawDatabaseReadinessFailure } =
      await import("../state/openclaw-database-preflight.js");
    const schemas = await preflightOpenClawDatabaseSchemas({
      env,
      scope: "state",
      openStateSchemaReadAdmission: openDoctorStateSchemaReadAdmission,
    });
    const unreadable = schemas.indeterminate.find((database) => database.kind === "state");
    if (unreadable) {
      throw new DoctorUnreadableStateDatabaseError(unreadable.path, unreadable.reason, {
        cause: getOpenClawDatabaseReadinessFailure(unreadable),
      });
    }
    throw error;
  }
}

function describeHolders(pids: readonly number[]) {
  const shown = pids.length > 3 ? `${pids.slice(0, 3).join(", ")}, ...` : pids.join(", ");
  return `OpenClaw ${pids.length === 1 ? "process" : "processes"} ${shown}`;
}

export async function admitDoctorAgentLeases(params: {
  state: {
    readonly env: NodeJS.ProcessEnv;
    run<T>(operation: () => T): T;
    release(): Promise<Error | undefined>;
  };
  wait: boolean;
  acquire: () => Promise<void>;
  assertCurrent?: () => void;
  signal: AbortSignal;
  log: (message: string) => void;
}): Promise<void> {
  const { readActiveOpenClawAgentDatabaseLeasesReadOnly } =
    await import("../state/openclaw-agent-db-lease-inspection.js");
  const foreignHolders = (pids: readonly number[]) =>
    pids.length > 0 && !pids.includes(process.pid) ? pids : undefined;
  const startedAt = performance.now();
  let deadlineMs: number | undefined;
  let holders: readonly number[];
  let waited = false;
  let nextProgressAt = 0;
  for (;;) {
    await params.acquire();
    try {
      await params.state.run(() =>
        assertDoctorAgentLeaseAdmission(params.state.env, params.signal),
      );
      if (waited) {
        params.log(
          `Agent databases closed after ${formatDoctorWaitSeconds(performance.now() - startedAt)}; continuing Doctor maintenance.`,
        );
      }
      return;
    } catch (error) {
      const cause = error instanceof DoctorMaintenanceRefusalError ? error.cause : undefined;
      const foreign =
        params.wait && cause instanceof OpenClawAgentDatabaseLeaseActiveError
          ? foreignHolders(cause.ownerPids)
          : undefined;
      if (!foreign) {
        throw error;
      }
      holders = foreign;
      deadlineMs ??= await resolveDoctorMaintenanceWaitDeadlineMs(params.state.env);
      if (performance.now() >= deadlineMs) {
        throw waited
          ? createDoctorAgentLeaseRefusal(params.state.env, {
              cause,
              detail: `Waited ${formatDoctorWaitSeconds(performance.now() - startedAt)}; database held by PID ${holders.slice(0, 3).join(", ")}${holders.length > 3 ? ", ..." : ""}.`,
            })
          : error;
      }
      waited = true;
    }
    const releaseFailure = await params.state.release();
    if (releaseFailure) {
      throw releaseFailure;
    }
    let pollMs = 100;
    for (;;) {
      params.signal.throwIfAborted();
      params.assertCurrent?.();
      const now = performance.now();
      if (now >= deadlineMs) {
        break;
      }
      if (now >= nextProgressAt) {
        params.log(
          nextProgressAt === 0
            ? `Waiting up to ${formatDoctorWaitSeconds(deadlineMs - now)} for ${describeHolders(holders)} to close an agent database before Doctor maintenance. Let it finish, or stop it to continue sooner.`
            : `Still waiting for ${describeHolders(holders)} to close an agent database (${formatDoctorWaitSeconds(now - startedAt)} of ${formatDoctorWaitSeconds(deadlineMs - startedAt)}).`,
        );
        nextProgressAt = now + DOCTOR_MAINTENANCE_WAIT_PROGRESS_INTERVAL_MS;
      }
      await sleep(Math.min(pollMs, deadlineMs - now), params.signal);
      pollMs = Math.min(pollMs * 2, 2_000);
      let live: readonly number[];
      try {
        live = [
          ...new Set(
            (
              await readActiveOpenClawAgentDatabaseLeasesReadOnly(
                { env: params.state.env },
                openDoctorStateSchemaReadAdmission,
                params.signal,
              )
            ).map((row) => row.owner_pid),
          ),
        ];
      } catch (error) {
        if (error instanceof SqliteSnapshotCleanupError || hasCommandProcessCleanupError(error)) {
          throw error;
        }
        params.signal.throwIfAborted();
        break;
      }
      if (!foreignHolders(live)) {
        break;
      }
      holders = live;
    }
  }
}
