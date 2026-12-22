import { formatErrorMessage } from "../infra/errors.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { collectReleases } from "./store.js";

export async function cleanUpReleases(
  prefix: string,
  runId: string | undefined,
  preparation?: { env: NodeJS.ProcessEnv; keep: readonly string[] },
): Promise<void> {
  const { warnings } = await collectReleases(prefix, {
    ...preparation,
    reclaimSurplus: Boolean(preparation),
  }).catch((error: unknown) => ({
    warnings: [`Release collection failed: ${formatErrorMessage(error)}`],
  }));
  if (!warnings.length) {
    return;
  }
  const log = createSubsystemLogger(preparation ? "update" : "gateway/update-run");
  for (const warning of warnings) {
    log.warn(warning);
  }
  if (runId) {
    await recordUpdateRunStepAsync(
      runId,
      {
        step: "warning:release-cleanup",
        status: "completed",
        detail:
          "OpenClaw couldn’t remove an old version. If this happens again, stop and start the Gateway when it’s idle.",
      },
      { env: preparation?.env },
    ).catch((error: unknown) =>
      log.warn(`Could not record cleanup warning: ${formatErrorMessage(error)}`),
    );
  }
}
