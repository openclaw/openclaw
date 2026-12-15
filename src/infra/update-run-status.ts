import { formatErrorMessage } from "./errors.js";
import { StateDatabaseOfflineMaintenanceError } from "./gateway-state-owner-errors.js";
import {
  inspectUpdateRunAbandonment,
  needsPostCoreRepair,
  staleUpdateRunGuidance,
} from "./update-run-activity.js";
import { reconcileAbandonedUpdateRunsAsync } from "./update-run-ledger.js";
import {
  LEGACY_UPDATE_RUN_ADVISORY,
  LEGACY_UPDATE_RUN_EXPIRED_REASON,
} from "./update-run-legacy-expiry.js";
import {
  selectUpdateOwedSteps,
  UPDATE_OWED_STEP_HISTORY,
  type UpdateOwedStep,
} from "./update-run-owed-step.js";
import { getUpdateRunHistoryStatusAsync, listUpdateRunsAsync } from "./update-run-reader.js";
import { isAcknowledgedAbandonedUpdateRun, toPublicUpdateRun } from "./update-run-record.js";

export function formatUpdateStatusInspectionError(error: unknown): string {
  if (!(error instanceof StateDatabaseOfflineMaintenanceError)) {
    return formatErrorMessage(error);
  }
  const holder = error.holderPid === undefined ? "" : ` (holder PID ${error.holderPid})`;
  return `Temporarily unavailable during offline SQLite maintenance${holder}. Retry after maintenance finishes.`;
}

export async function readUpdateRunStatusWithOwedSteps(
  onStatus: (status: UpdateRunStatus) => void,
): Promise<UpdateRunStatus & { owedSteps?: UpdateOwedStep[] }> {
  let healed = false;
  const status = await readUpdateRunStatus(() => {
    healed = true;
  });
  onStatus(status);
  if (!("lastRun" in status) || !status.lastRun) {
    return status;
  }
  const owedSteps = await listUpdateRunsAsync(
    { limit: UPDATE_OWED_STEP_HISTORY },
    {},
    { current: healed },
  ).then(selectUpdateOwedSteps, () => []);
  return owedSteps.length ? { ...status, owedSteps } : status;
}

type UpdateRunStatus = Awaited<ReturnType<typeof readUpdateRunStatus>>;

export async function readUpdateRunStatus(onHealed?: () => void) {
  let runReconciliationError: string | undefined;
  let healed = false;
  try {
    healed = (await reconcileAbandonedUpdateRunsAsync({ statusOnly: true })).length > 0;
    if (healed) {
      onHealed?.();
    }
  } catch (error) {
    runReconciliationError = formatUpdateStatusInspectionError(error);
  }
  try {
    const {
      activeRun,
      lastRun,
      expiredRun: expired,
    } = await getUpdateRunHistoryStatusAsync({}, { current: healed });
    let abandonment = activeRun ? inspectUpdateRunAbandonment(activeRun) : undefined;
    if (activeRun && !abandonment && !needsPostCoreRepair(activeRun)) {
      const { isUpdatePreparationOwnerConfirmedDead } = await import("../update/store.js");
      if (await isUpdatePreparationOwnerConfirmedDead(activeRun.runId).catch(() => false)) {
        abandonment = "prepare-owner-dead";
      }
    }
    const staleGuidance = activeRun ? staleUpdateRunGuidance(activeRun) : undefined;
    return {
      ...(runReconciliationError ? { runReconciliationError } : {}),
      ...(activeRun ? { activeRun: toPublicUpdateRun(activeRun) } : {}),
      ...(lastRun ? { lastRun: toPublicUpdateRun(lastRun) } : {}),
      ...(staleGuidance && activeRun
        ? { staleRun: { runId: activeRun.runId, guidance: staleGuidance } }
        : {}),
      ...(abandonment && abandonment !== LEGACY_UPDATE_RUN_EXPIRED_REASON && activeRun
        ? {
            abandonedRun: {
              runId: activeRun.runId,
              rule: abandonment,
              nextAction:
                abandonment === "prepare-owner-dead"
                  ? "Restart the Gateway or run `openclaw update repair` before retrying the update."
                  : "Run `openclaw update repair` before retrying the update.",
            },
          }
        : {}),
      ...(expired && !isAcknowledgedAbandonedUpdateRun(expired)
        ? {
            advisories: [
              {
                runId: expired.runId,
                reason: LEGACY_UPDATE_RUN_EXPIRED_REASON,
                message:
                  expired.runId === (activeRun ?? lastRun)?.runId
                    ? LEGACY_UPDATE_RUN_ADVISORY
                    : "Historical update: a 2026.9.2-era update never progressed past admission and was treated as abandoned after 24 h.",
              },
            ],
          }
        : {}),
    };
  } catch (error) {
    return {
      runStatusError: formatUpdateStatusInspectionError(error),
      ...(error instanceof StateDatabaseOfflineMaintenanceError
        ? { runStatusPending: "offline-maintenance" as const }
        : {}),
    };
  }
}
