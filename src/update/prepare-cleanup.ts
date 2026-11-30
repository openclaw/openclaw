import path from "node:path";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../infra/errors.js";
import { gitCommandArgv } from "../infra/git-exec.js";
import {
  describeRetainedReleases,
  discardReleaseTree,
} from "../infra/package-release-retention.js";
import { UPDATE_RUN_TEXT_LIMIT } from "../infra/update-run-limits.js";
import { recordUpdateRunStepAsync } from "../infra/update-run-write.async.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { readTrial, type Staging } from "./store.js";

export function createCleanupReporter(runId: string, env: NodeJS.ProcessEnv) {
  const cleanupWarnings: string[] = [];
  return async (warnings: string[]) => {
    if (!warnings.length) {
      return;
    }
    cleanupWarnings.push(...warnings);
    // A full disk can also refuse the warning receipt. Keep the preparation result intact.
    const detail = cleanupWarnings
      .map((warning) =>
        sliceUtf16Safe(warning, 0, Math.floor(UPDATE_RUN_TEXT_LIMIT / cleanupWarnings.length) - 1),
      )
      .join("\n");
    const saved = await recordUpdateRunStepAsync(
      runId,
      { step: "warning:release-cleanup", status: "completed", detail, endedAtMs: Date.now() },
      { env },
    ).catch(() => undefined);
    if (!saved) {
      createSubsystemLogger("update").warn(
        `Could not record release cleanup in update history: ${detail}`,
      );
    }
  };
}

/** A renamed candidate is still disposable unless the trial write reached its atomic rename. */
export async function discardUnpublishedStaging(
  staging: Staging,
  prefix: string,
  gitCheckout?: string,
): Promise<string[]> {
  try {
    const trial = path.basename(staging.path) === staging.id ? await readTrial(prefix) : null;
    if (
      trial &&
      [trial.target, trial.previous].some(
        (root) => path.resolve(prefix, root) === staging.releaseRoot,
      )
    ) {
      return [];
    }
    if (gitCheckout) {
      await runCommandWithTimeout(
        gitCommandArgv(gitCheckout, ["worktree", "remove", "--force", staging.releaseRoot]),
        { timeoutMs: 30_000, killProcessTree: true },
      ).catch(() => undefined);
    }
    const failure = await discardReleaseTree(staging.path);
    return failure ? [describeRetainedReleases([failure])] : [];
  } catch (error) {
    return [`Release cleanup skipped: ${formatErrorMessage(error)}`];
  }
}
