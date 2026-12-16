import { stat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { hasErrnoCode } from "../../infra/errno.js";
import type { SqliteArchiveOneShotWorkerData } from "./session-accessor.sqlite-archive-types.js";

export async function prepareSessionArchiveSnapshot(sourceStorePath: string) {
  const revision = async () => {
    try {
      const directory = await stat(sourceStorePath + ".trajectories", { bigint: true });
      return [directory.dev, directory.ino, directory.mtimeNs].join(":");
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        throw error;
      }
      return undefined;
    }
  };
  const before = await revision();
  return async (database: DatabaseSync) => {
    await embedSessionColdArchivesInSnapshot({ database, sourceStorePath });
    if ((await revision()) !== before) {
      throw new Error("Trajectory files changed during backup. Retry the backup.");
    }
  };
}

export async function embedSessionColdArchivesInSnapshot(params: {
  database: DatabaseSync;
  sourceStorePath: string;
}): Promise<void> {
  const snapshotPath = params.database.location();
  if (!snapshotPath) {
    throw new Error("Cold archive embedding requires a file-backed private snapshot");
  }
  const { runSqliteTranscriptArchiveWorkerOperation } =
    await import("./session-accessor.sqlite-archive.js");
  await runSqliteTranscriptArchiveWorkerOperation<void>({
    expectedMessageType: "done",
    nativeLocations: [snapshotPath],
    workerData: {
      type: "sqlite-transcript-archive-v2",
      operation: "cold-embed-snapshot",
      snapshotPath,
      sourceStorePath: params.sourceStorePath,
    } satisfies SqliteArchiveOneShotWorkerData,
  });
}
