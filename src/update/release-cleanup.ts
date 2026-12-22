import { formatErrorMessage } from "../infra/errors.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { collectReleases } from "./store.js";

export async function cleanUpReleases(prefix: string, runId: string | undefined): Promise<void> {
  const { warnings } = await collectReleases(prefix).catch((error: unknown) => ({
    warnings: [`Release collection failed: ${formatErrorMessage(error)}`],
  }));
  if (!warnings.length) {
    return;
  }
  const log = createSubsystemLogger("gateway/update-run");
  for (const warning of warnings) {
    log.warn(warning);
  }
  if (runId) {
    await recordUpdateRunStepAsync(runId, {
      step: "warning:release-cleanup",
      status: "completed",
      detail:
        "OpenClaw couldn’t remove an old version. If this happens again, stop and start the Gateway when it’s idle.",
    }).catch((error: unknown) =>
      log.warn(`Could not record cleanup warning: ${formatErrorMessage(error)}`),
    );
  }
}
