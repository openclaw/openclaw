import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import type { DatabaseSync } from "node:sqlite";
import { ignoreMissingPath } from "../../infra/errno.js";
import { resolveDatabasePathKeyAsync } from "../../infra/sqlite-worker-identity.js";
import { trajectoryLogFiles } from "../../trajectory/runtime-log.js";
import type { SqliteArchiveOneShotWorkerData } from "./session-accessor.sqlite-archive-types.js";

export async function prepareSessionArchiveSnapshot(sourceStorePath: string) {
  const logStore = await resolveDatabasePathKeyAsync(sourceStorePath);
  const revision = async () => {
    const digest = createHash("sha256");
    const directory = await stat(logStore + ".trajectories", { bigint: true }).catch(
      ignoreMissingPath,
    );
    if (!directory) {
      return undefined;
    }
    digest.update([directory.dev, directory.ino, directory.mtimeNs].join(":"));
    for (const file of (await trajectoryLogFiles(logStore)).toSorted()) {
      const entry = await stat(file, { bigint: true });
      digest.update([file, entry.dev, entry.ino, entry.size, entry.mtimeNs].join(":"));
    }
    return digest.digest("hex");
  };
  const before = await revision();
  return async (database: DatabaseSync) => {
    await embedSessionColdArchivesInSnapshot({ database, sourceStorePath });
    if ((await revision()) !== before) {
      throw new Error("Trajectory files changed during backup. Retry the backup.");
    }
  };
}

async function embedSessionColdArchivesInSnapshot(params: {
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
