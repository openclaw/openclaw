import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import { shortenHomePath } from "../utils.js";

export async function removeAgentSessionStores(
  cfg: OpenClawConfig,
  runtime: RuntimeEnv,
  dryRun: boolean,
  skippedPaths: readonly string[] = [],
): Promise<void> {
  const { previewSessionStoreReset, resetSessionStore } =
    await import("../config/sessions/session-accessor.sqlite-reset.js");
  const { resolveAllAgentSessionStoreTargetsSync } = await import("../config/sessions/targets.js");
  const failures: string[] = [];
  const skippedStores = new Set<string>();
  const targets = resolveAllAgentSessionStoreTargetsSync(cfg, {
    onResolvedTarget(selected, physical) {
      if (skippedPaths.some((db) => isSameOpenClawAgentDatabasePath(db, physical.storePath))) {
        skippedStores.add(selected.storePath);
      }
    },
  });
  for (const target of targets) {
    if (skippedStores.has(target.storePath)) {
      continue;
    }
    try {
      const preview = previewSessionStoreReset(target);
      const label = shortenHomePath(preview.databasePath);
      if (dryRun) {
        runtime.log(
          `[dry-run] remove session history from ${label}: ${preview.sessionKeys.length} sessions, ${preview.transcriptCount} transcripts, ${preview.archiveCount} retained archives`,
        );
        for (const sessionKey of preview.sessionKeys) {
          runtime.log(`[dry-run] remove session ${sessionKey}`);
        }
        for (const artifact of preview.artifactPaths) {
          runtime.log(`[dry-run] remove ${shortenHomePath(artifact)}`);
        }
      } else {
        await resetSessionStore(target);
        runtime.log(`Removed session history from ${label}`);
      }
    } catch (error) {
      failures.push(`${shortenHomePath(target.storePath)}: ${String(error)}`);
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
}
