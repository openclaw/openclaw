import type { beginDoctorMaintenance } from "../commands/doctor-maintenance.js";
import { isPostCoreConvergencePass } from "../commands/doctor/shared/update-phase.js";
import { retainCurrentDeferredUpdateWarnings } from "../infra/deferred-update-warnings.js";
import { UPDATE_RUN_ID_ENV } from "../infra/update-control-plane-sentinel.js";
import { resolveDoctorUpdateRun } from "../infra/update-deferred-model-retirement.js";
import { formatUpdateDoctorConfigChange } from "../infra/update-doctor-config.js";
import {
  writeUpdatePostInstallDoctorResult,
  type DoctorConfigCapture,
  type UpdatePostInstallDoctorResult,
} from "../infra/update-doctor-result.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { hasCommandProcessCleanupError } from "../process/exec-result.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { collectDoctorHealthResultWarnings } from "./doctor-health-contribution.js";
import type { DoctorHealthFlowContext } from "./doctor-health-contributions.js";

export async function publishDoctorUpdateResult(params: {
  updateResult: { resultPath?: string; capture: DoctorConfigCapture };
  doctorResult: UpdatePostInstallDoctorResult;
  healthContext: DoctorHealthFlowContext | undefined;
  maintenance: Awaited<ReturnType<typeof beginDoctorMaintenance>>;
  startupWarnings?: readonly string[];
}): Promise<void> {
  const { updateResult, doctorResult, healthContext, maintenance } = params;
  for (const change of updateResult.capture.configChanges) {
    createSubsystemLogger("update").warn(formatUpdateDoctorConfigChange(change));
  }
  const warnings = await retainCurrentDeferredUpdateWarnings(
    collectDoctorHealthResultWarnings({
      healthContext,
      startupWarnings: params.startupWarnings,
      resultWarnings: doctorResult.warnings,
      maintenanceWarnings: maintenance?.warnings,
    }),
    { readUpdateRun: () => resolveDoctorUpdateRun(healthContext?.env ?? process.env) },
  );
  updateResult.capture.warnings = warnings;
  if (!updateResult.resultPath) {
    return;
  }
  const env = healthContext?.env ?? process.env;
  if (updateResult.capture.configChanges.some((change) => change.kind === "migration")) {
    const runId = env[UPDATE_RUN_ID_ENV]?.trim() || resolveDoctorUpdateRun(env)?.runId;
    if (runId) {
      try {
        await recordUpdateRunStepAsync(
          runId,
          {
            step: isPostCoreConvergencePass(env)
              ? "plugins:doctor-config"
              : "doctor-config:openclaw doctor",
            status: "completed",
            configChanges: updateResult.capture.configChanges,
          },
          { env, context: captureOpenClawStateWorkerContext({ env }) },
        );
      } catch (error) {
        if (hasCommandProcessCleanupError(error)) {
          throw error;
        }
        createSubsystemLogger("update").warn(
          "Settings changes could not be saved to update history.",
        );
      }
    }
  }
  const outcome = { ...doctorResult };
  delete outcome.warnings;
  delete outcome.deferredInspectionCheckIds;
  await writeUpdatePostInstallDoctorResult({
    resultPath: updateResult.resultPath,
    result: {
      ...outcome,
      ...(updateResult.capture.deferredInspectionCheckIds
        ? { deferredInspectionCheckIds: updateResult.capture.deferredInspectionCheckIds }
        : {}),
      ...(maintenance?.databaseWrites ? { databaseWrites: maintenance.databaseWrites } : {}),
      ...(updateResult.capture.fileWrites
        ? { configFileWrites: updateResult.capture.fileWrites }
        : {}),
      ...(warnings.length ? { warnings } : {}),
      ...(updateResult.capture.configChanges.length
        ? { configChanges: updateResult.capture.configChanges }
        : {}),
      ...(updateResult.capture.configWriteRefusal
        ? { configWriteRefusal: updateResult.capture.configWriteRefusal }
        : {}),
      configHash: updateResult.capture.hash,
      ...(updateResult.capture.inputHash === undefined
        ? {}
        : { configInputHash: updateResult.capture.inputHash }),
    },
  });
}
