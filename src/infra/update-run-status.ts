import { formatErrorMessage } from "./errors.js";
import { StateDatabaseOfflineMaintenanceError } from "./gateway-state-owner-errors.js";
import { inspectUpdateRunAbandonment, staleUpdateRunGuidance } from "./update-run-activity.js";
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
import { readLastInstalledRun } from "./update-run-plugin-warning.js";
import { getUpdateRunHistoryStatusAsync, listUpdateRunsAsync } from "./update-run-reader.js";
import {
  isAcknowledgedAbandonedUpdateRun,
  toPublicUpdateRun,
  type UpdateRunRecord,
} from "./update-run-record.js";

export function formatUpdateStatusInspectionError(error: unknown): string {
  if (!(error instanceof StateDatabaseOfflineMaintenanceError)) {
    return formatErrorMessage(error);
  }
  const holder = error.holderPid === undefined ? "" : ` (holder PID ${error.holderPid})`;
  return `Temporarily unavailable during offline SQLite maintenance${holder}. Retry after maintenance finishes.`;
}

export async function readUpdateRunStatusWithOwedSteps(
  onStatus: (status: UpdateRunStatus) => void,
): Promise<
  UpdateRunStatus & { owedSteps?: UpdateOwedStep[]; earlierInstalledRun?: UpdateRunRecord }
> {
  let healed = false;
  const status = await readUpdateRunStatus(() => {
    healed = true;
  });
  onStatus(status);
  if (!("lastRun" in status) || !status.lastRun) {
    return status;
  }
  const [runs, installedRun] = await Promise.all([
    listUpdateRunsAsync(
      { limit: UPDATE_OWED_STEP_HISTORY, excludeReason: "dry-run" },
      {},
      { current: healed },
    ).catch(() => []),
    readLastInstalledRun(healed).catch(() => undefined),
  ]);
  const owedSteps = selectUpdateOwedSteps(runs);
  const displayedRunId = (status.activeRun ?? status.lastRun).runId;
  return {
    ...status,
    ...(owedSteps.length ? { owedSteps } : {}),
    ...(installedRun && installedRun.runId !== displayedRunId
      ? { earlierInstalledRun: installedRun }
      : {}),
  };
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
    const abandonment = activeRun ? inspectUpdateRunAbandonment(activeRun) : undefined;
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
              nextAction: "Run `openclaw update repair` before retrying the update.",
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
