import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ignoreMissingPath } from "../../infra/errno.js";
import { resolveDatabasePathKeyAsync } from "../../infra/sqlite-worker-identity.js";
import { trajectoryLogFiles } from "../../trajectory/runtime-log.js";
import type { SqliteArchiveOneShotWorkerData } from "./session-accessor.sqlite-archive-types.js";

type LogRevision = { file: string; size: bigint; identity: string };
type SourceRevision = { directory: string | undefined; files: LogRevision[] };

class TrajectoryCaptureChangedError extends Error {}

function identity(stat: {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

async function sourceRevision(logStore: string): Promise<SourceRevision> {
  const directory = logStore + ".trajectories";
  const before = await fs.stat(directory, { bigint: true }).catch(ignoreMissingPath);
  const files: LogRevision[] = [];
  if (before) {
    for (const file of (await trajectoryLogFiles(logStore)).toSorted()) {
      const stat = await fs.stat(file, { bigint: true }).catch((error: unknown) => {
        // SAFETY: fs.stat rejects missing files with a Node error carrying the ENOENT code.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new TrajectoryCaptureChangedError("Trajectory log disappeared during capture");
        }
        throw error;
      });
      if (!stat.isFile()) {
        throw new TrajectoryCaptureChangedError("Trajectory log changed type during capture");
      }
      files.push({ file, size: stat.size, identity: identity(stat) });
    }
  }
  const after = await fs.stat(directory, { bigint: true }).catch(ignoreMissingPath);
  if (identityOrMissing(before) !== identityOrMissing(after)) {
    throw new TrajectoryCaptureChangedError(
      "Trajectory files changed while preparing backup capture",
    );
  }
  return { directory: identityOrMissing(after), files };
}

function identityOrMissing(stat: BigIntStats | undefined) {
  return stat ? identity(stat) : undefined;
}

function sameRevision(left: SourceRevision, right: SourceRevision) {
  return (
    left.directory === right.directory &&
    left.files.length === right.files.length &&
    left.files.every(
      (entry, index) =>
        entry.file === right.files[index]?.file && entry.identity === right.files[index]?.identity,
    )
  );
}

export async function prepareSessionArchiveSnapshot(sourceStorePath: string, stagingRoot: string) {
  const logStore = await resolveDatabasePathKeyAsync(sourceStorePath);
  let staged: string | undefined;
  let revision: SourceRevision | undefined;
  const cleanup = async () => {
    if (staged) {
      await fs.rm(staged, { recursive: true, force: true });
      staged = undefined;
      revision = undefined;
    }
  };
  const stageOnce = async () => {
    await cleanup();
    const directory = await fs.mkdtemp(
      path.toNamespacedPath(path.join(stagingRoot, ".trajectory-backup-")),
    );
    const logs = path.join(directory, "logs");
    try {
      await fs.mkdir(logs, { mode: 0o700 });
      const before = await sourceRevision(logStore);
      for (const entry of before.files) {
        const target = path.join(logs, path.basename(entry.file));
        await fs
          .copyFile(entry.file, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
          .catch((error: unknown) => {
            // SAFETY: fs.copyFile rejects missing files with a Node error carrying the ENOENT code.
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              throw new TrajectoryCaptureChangedError("Trajectory log disappeared during staging");
            }
            throw error;
          });
        if (BigInt((await fs.stat(target)).size) !== entry.size) {
          throw new TrajectoryCaptureChangedError(
            "Trajectory file changed while staging backup capture",
          );
        }
      }
      staged = directory;
      revision = before;
    } catch (error) {
      await fs.rm(directory, { recursive: true, force: true });
      throw error;
    }
  };
  const stage = async () => {
    // A writer can change a log while its first copy is in flight. Give that
    // short capture the same bounded recovery as a change at the SQLite cut.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await stageOnce();
        return;
      } catch (error) {
        if (!(error instanceof TrajectoryCaptureChangedError)) {
          throw error;
        }
        if (attempt === 2) {
          throw new Error(
            "Trajectory files changed during backup capture. Retry when trajectory activity settles.",
            { cause: error },
          );
        }
      }
    }
  };
  const validate = async () => {
    if (!revision || !sameRevision(revision, await sourceRevision(logStore))) {
      throw new TrajectoryCaptureChangedError(
        "Trajectory files changed during backup capture. Retry when trajectory activity settles.",
      );
    }
  };
  return {
    // Stage complete files before the database read transaction. The second scan
    // admits only a source generation unchanged across the SQLite snapshot cut.
    stage,
    validate,
    captureSource: async (begin: () => void, rollback: () => void) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          if (!staged) {
            await stage();
          }
          begin();
          await validate();
          return;
        } catch (error) {
          rollback();
          await cleanup();
          if (!(error instanceof TrajectoryCaptureChangedError)) {
            throw error;
          }
          if (attempt === 2) {
            throw new Error(
              "Trajectory files changed during backup capture. Retry when trajectory activity settles.",
              { cause: error },
            );
          }
        }
      }
    },
    embed: async (database: DatabaseSync) => {
      if (!staged && (await trajectoryLogFiles(logStore)).length) {
        throw new Error("Trajectory logs require a captured SQLite source generation");
      }
      await embedSessionColdArchivesInSnapshot({
        database,
        sourceStorePath,
        trajectoryDirectory: staged && path.join(staged, "logs"),
      });
    },
    cleanup,
    [Symbol.asyncDispose]: cleanup,
  };
}

async function embedSessionColdArchivesInSnapshot(params: {
  database: DatabaseSync;
  sourceStorePath: string;
  trajectoryDirectory?: string;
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
      trajectoryDirectory: params.trajectoryDirectory,
    } satisfies SqliteArchiveOneShotWorkerData,
  });
}
