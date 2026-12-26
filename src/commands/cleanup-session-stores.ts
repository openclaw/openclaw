import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { RuntimeEnv } from "../runtime.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import { shortenHomePath } from "../utils.js";

export async function prepareAgentSessionCleanup(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv = process.env,
) {
  const { prepareSessionStoreTargetInventory } =
    await import("../config/sessions/session-store-target-inventory.js");
  const { listConfiguredSessionStoreAgentIds } =
    await import("../config/sessions/targets-configured-agents.js");
  return prepareSessionStoreTargetInventory(
    cfg,
    listConfiguredSessionStoreAgentIds(cfg),
    env,
    "recovery",
  );
}

export async function removeAgentSessionStores(
  request: Awaited<ReturnType<typeof prepareAgentSessionCleanup>>,
  runtime: RuntimeEnv,
  dryRun: boolean,
  skippedPaths: readonly string[] = [],
): Promise<void> {
  const { previewSessionStoreReset, resetSessionStore } =
    await import("../config/sessions/session-accessor.sqlite-reset.js");
  const { prepareSessionStoreTargetInventoryRead } =
    await import("../config/sessions/session-store-target-runtime.js");
  const targets = await prepareSessionStoreTargetInventoryRead(request).withRead(
    async ({ agents }) =>
      agents.flatMap(({ result, reads }) =>
        result.available
          ? result.targets.map((selected, index) => {
              const physical = reads[index]!.target;
              return {
                ...selected,
                database: { agentId: physical.agentId, path: physical.storePath },
              };
            })
          : [],
      ),
  );
  const held = request.recoveryExclusions;
  const failures = (held?.agentIds ?? []).map(
    (id) => `Session store for ${id} is unavailable for reset`,
  );
  const configured = [
    ...targets.map(({ database }) => database.path),
    ...(held?.databasePaths ?? []),
  ];
  const previouslyReset: string[] = [];
  for (const target of targets) {
    if (skippedPaths.some((db) => isSameOpenClawAgentDatabasePath(db, target.database.path))) {
      continue;
    }
    try {
      const preview = previewSessionStoreReset(target, { configured, previouslyReset });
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
        if (preview.unverifiedSibling) {
          throw new Error(preview.unverifiedSibling);
        }
        previouslyReset.push(preview.databasePath);
      } else {
        await resetSessionStore(target, { configured });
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
