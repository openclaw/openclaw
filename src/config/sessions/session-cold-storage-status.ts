import fs from "node:fs/promises";
import path from "node:path";
import { iterateProjectedAgentRunSessionKeys } from "../../infra/agent-run-projection.js";
import { buildProjectedAgentRunIndex } from "../../infra/agent-run-registry.js";
import { ignoreMissingPath } from "../../infra/errno.js";
import { statIfExists } from "../../infra/path-existence.js";
import { collectSessionControllerTargets } from "../../sessions/session-controller.lifecycle.js";
import { isIncognitoOpenClawAgentSqlitePath } from "../../state/openclaw-agent-db.paths.js";
import { preparePersonalSessionPins } from "../../state/user-preferences-session-pins.js";
import type { OpenClawConfig } from "../types.js";
import { resolveSessionArtifactDirectory } from "./paths.js";
import { withSessionColdStorageInventory } from "./session-cold-storage-targets.js";
import { withSessionHistoryWorkerDatabases } from "./session-transcript-worker-runtime.js";
import { resolveSessionColdStorageConfig } from "./store-maintenance.js";

async function fileBytes(pathname: string): Promise<number> {
  return (await statIfExists(pathname))?.size ?? 0;
}

export async function getSessionColdStorageStatus(config: OpenClawConfig) {
  const storage = resolveSessionColdStorageConfig(config.session?.maintenance);
  const detachDays = storage.enabled ? storage.detachArchivedAfterDays : undefined;
  const cutoff =
    detachDays === undefined ? undefined : Date.now() - detachDays * 24 * 60 * 60 * 1000;
  const { result } = await withSessionColdStorageInventory(
    config,
    "status",
    async (inventory, env, assertCurrent) => {
      const stores = inventory.agents.flatMap(({ reads }) =>
        reads
          .filter(
            ({ database }) =>
              !isIncognitoOpenClawAgentSqlitePath(database.path, {
                agentId: database.agentId,
                env,
              }),
          )
          .map(({ database, target, readIdentity, readCustody }) => ({
            agentId: database.agentId,
            path: database.path,
            env,
            storePath: target.storePath,
            readIdentity,
            readCustody,
          })),
      );
      const personalPins =
        cutoff === undefined ? undefined : await preparePersonalSessionPins({ env });
      return withSessionHistoryWorkerDatabases(stores, async (owners) => {
        const results = await Promise.allSettled(
          stores.map(async ({ agentId, storePath }, index) => {
            const owner = owners[index]!;
            const counts = await owner.readColdStorageInventory({
              env,
              ...(cutoff !== undefined && {
                detachPreview: {
                  cutoff,
                  admissionIdentities: [
                    ...(collectSessionControllerTargets(undefined, storePath).get(storePath) ?? []),
                    ...iterateProjectedAgentRunSessionKeys(buildProjectedAgentRunIndex()),
                    ...(personalPins?.sessionKeys ?? []),
                  ],
                },
              }),
            });
            assertCurrent();
            owner.assertCurrent();
            const directory = path.join(resolveSessionArtifactDirectory(storePath), "cold");
            const files =
              (await fs.readdir(directory, { withFileTypes: true }).catch(ignoreMissingPath)) ?? [];
            const archiveBytes = (
              await Promise.all(
                files
                  .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl.zst"))
                  .map((entry) => fileBytes(path.join(directory, entry.name))),
              )
            ).reduce((sum, bytes) => sum + bytes, 0);
            const { hotTranscripts, coldTranscripts, embeddedArchiveBytes } = counts;
            const stored = {
              agentId,
              storePath,
              hotTranscripts,
              coldTranscripts,
              embeddedArchiveBytes,
              databaseBytes: await fileBytes(storePath),
              walBytes: await fileBytes(`${storePath}-wal`),
              archiveBytes,
            };
            return counts.detachPreview
              ? Object.assign(stored, { detachPreview: counts.detachPreview })
              : stored;
          }),
        );
        assertCurrent();
        return results.map((settled) => {
          if (settled.status === "rejected") {
            throw settled.reason;
          }
          return settled.value;
        });
      });
    },
  );
  return result;
}
