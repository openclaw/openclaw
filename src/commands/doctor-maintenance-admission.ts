import { captureUpdateCommandExecutorAuthority } from "../cli/update-cli/update-command-executor-capabilities.js";
import type { PreManagedServiceStop } from "../cli/update-cli/update-command-service-maintenance.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import { StateDatabaseOfflineMaintenanceError } from "../infra/gateway-state-owner-errors.js";
import { observeUpdateAdmission } from "../infra/update-admission-diagnostic.js";
import { UPDATE_RUN_ID_ENV } from "../infra/update-control-plane-sentinel.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { createUpdateFailureFact } from "../infra/update-failure-facts.js";
import { inspectUpdateRepairDriverAdmission } from "../infra/update-run-activity.js";
import { recordUpdateRunRepairContinuation } from "../infra/update-run-ledger.js";
import { createUpdateRunAdmissionReader } from "../infra/update-run-reader.js";
import type { UpdateRunRecord } from "../infra/update-run-record.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { openDoctorStateSchemaReadAdmission } from "../state/openclaw-state-db-doctor-schema.js";
import { readDoctorGatewayOwnerLease } from "./doctor-maintenance-inspection.js";
import type { createDoctorMaintenanceState } from "./doctor-maintenance-state.js";
import type { DoctorMaintenanceParams } from "./doctor-maintenance-types.js";

export function resolveDoctorUpdateAdmission(
  env: NodeJS.ProcessEnv,
  boundRunId?: string,
  legacyPostCore?: DoctorMaintenanceParams["legacyPostCore"],
): {
  assertCurrent: () => void;
  readContinuation: () => UpdateRunRecord | undefined;
  recordContinuation: () => void;
} {
  const inheritedRunId = (boundRunId ?? env[UPDATE_RUN_ID_ENV])?.trim();
  const readRuns = createUpdateRunAdmissionReader(
    { active: true, limit: 100, includeRunId: inheritedRunId },
    { env },
    openDoctorStateSchemaReadAdmission,
  );
  const readAdmission = () => {
    const runs = readRuns();
    // The shipped updater did not record a driver. Its already-admitted native
    // executor proves this exact post-core run; all other runs still use driver admission.
    if (legacyPostCore) {
      if (!inheritedRunId) {
        throw new Error("Legacy post-core Doctor requires its inherited update run.");
      }
      captureUpdateCommandExecutorAuthority(legacyPostCore.fence, inheritedRunId);
    }
    const admission = inspectUpdateRepairDriverAdmission(
      runs,
      inheritedRunId,
      legacyPostCore?.createdAtMs,
    );
    if (admission.kind === "conflict") {
      if (admission.reason === "ancestry-unverified") {
        throw new DoctorMaintenanceRefusalError(
          admission.message,
          { kind: "deferred", reason: "admission-unavailable" },
          {
            failureFacts: [
              createUpdateFailureFact(
                {
                  check: "update-driver-ancestry",
                  code: admission.reason,
                  message:
                    "Process ancestry unavailable. Restore procfs visibility or install a compatible proc-safe helper. After the recorded driver exits, run openclaw update repair.",
                },
                env,
              ),
            ],
          },
        );
      }
      return observeUpdateAdmission("driver-conflict", () => {
        throw new Error(admission.message);
      });
    }
    if (legacyPostCore && admission.kind !== "continuation") {
      throw new Error("Legacy post-core Doctor could not verify its active update run.");
    }
    return admission;
  };
  const admission = readAdmission();
  const continuation =
    admission.kind === "continuation"
      ? admission.run
      : admission.runs.find((run) => run.runId === inheritedRunId);
  return {
    assertCurrent: () => {
      readAdmission();
    },
    readContinuation: () => {
      const current = readAdmission();
      return current.kind === "continuation" ? current.run : undefined;
    },
    recordContinuation: () => {
      const current = readAdmission();
      if (
        !legacyPostCore &&
        continuation?.steps.some((step) => step.step === "finalize:repair-continuation")
      ) {
        const run =
          current.kind === "continuation"
            ? current.run
            : current.runs.find((entry) => entry.runId === continuation.runId);
        const step =
          current.kind === "continuation"
            ? "finalize:repair-continuation"
            : "finalize:repair-takeover";
        // Fresh admission still checks authority; an existing receipt needs no
        // writer admission or full integrity scan inside native service deadlines.
        if (run?.steps.some((entry) => entry.step === step)) {
          return;
        }
        recordUpdateRunRepairContinuation(continuation.runId, inheritedRunId, { env });
      }
    },
  };
}

/** A startup lease may defer inspection, never the service stop or an acquired writer. */
export function createDoctorStartupAdmission(options: {
  env: NodeJS.ProcessEnv;
  inspection: PreManagedServiceStop;
  state: Pick<
    Awaited<ReturnType<typeof createDoctorMaintenanceState>>,
    "acquire" | "owner" | "env"
  >;
  updateInProgress: boolean;
  signal: AbortSignal;
  remainingMs: () => number | undefined;
  onAuthorityRefused: () => void;
}) {
  const { env, inspection, state, signal, remainingMs, updateInProgress, onAuthorityRefused } =
    options;
  const readDuringStartup = async <T>(read: () => T | Promise<T>): Promise<T> => {
    if (!updateInProgress) {
      return await read();
    }
    const { readServiceStartupState } =
      await import("../cli/daemon-cli/service-start-maintenance.js");
    return await readServiceStartupState(read, "repair", undefined, {
      signal,
      remainingMs,
    });
  };
  const readAdmission = async <T>(read: () => T): Promise<T> => {
    try {
      return await readDuringStartup(read);
    } catch (error) {
      onAuthorityRefused();
      throw error;
    }
  };

  const acquireBeforeStop = async ({
    assertDeadline,
    assertCallerCurrent,
    admitted,
  }: {
    assertDeadline: (() => void) | undefined;
    assertCallerCurrent: (() => void) | undefined;
    admitted: ReturnType<typeof resolveDoctorUpdateAdmission> | undefined;
  }) => {
    const refusal = await readDuringStartup(async () => {
      try {
        await state.acquire(assertDeadline);
      } catch (error) {
        if (state.owner || hasCommandProcessCleanupError(error)) {
          return { error };
        }
        // A running managed Gateway legitimately owns this state until its
        // service is stopped. Any other holder is knowable before that mutation.
        const servingOwner = await readDoctorGatewayOwnerLease(state.env, signal);
        const legacyGatewayLock = servingOwner
          ? undefined
          : await readActiveGatewayLockIdentity({
              env: inspection.serviceEnv ?? env,
              requireInspection: true,
            });
        signal.throwIfAborted();
        assertCallerCurrent?.();
        try {
          admitted?.assertCurrent();
        } catch (admissionError) {
          if (
            !updateInProgress ||
            !(admissionError instanceof StateDatabaseOfflineMaintenanceError)
          ) {
            onAuthorityRefused();
          }
          throw admissionError;
        }
        if (
          !inspection.running ||
          !(
            (servingOwner?.state === "live" && servingOwner.mode === "supervised") ||
            (inspection.servicePid !== undefined &&
              legacyGatewayLock?.pid === inspection.servicePid)
          )
        ) {
          return { error };
        }
      }
      return undefined;
    });
    if (refusal) {
      throw refusal.error;
    }
  };
  return { readAdmission, acquireBeforeStop };
}
