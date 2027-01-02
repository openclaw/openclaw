import { isArtifactPreservingStateRead } from "../../state/artifact-preserving-state-reads.js";
import { resolvePathViaExistingAncestorSync } from "../boundary-path.js";
import { runSqliteReadOnlyWorker, runSqliteReadOnlyWorkerSync } from "../sqlite-readonly-worker.js";
import type { BackupEngine } from "./types.js";

export type { BackupEngine } from "./types.js";

export function readBackupEngine(sourcePath: string): BackupEngine {
  return runSqliteReadOnlyWorkerSync(
    sourcePath,
    undefined,
    isArtifactPreservingStateRead("shared", sourcePath)
      ? "backup-engine-preserving"
      : "backup-engine",
  );
}

export function readBackupEngineAsync(
  sourcePath: string,
  signal?: AbortSignal,
): Promise<BackupEngine> {
  return runSqliteReadOnlyWorker(sourcePath, {
    mode: isArtifactPreservingStateRead("shared", sourcePath)
      ? "backup-engine-preserving"
      : "backup-engine",
    signal,
  });
}

export function readBackupEngines(sourcePaths: readonly string[]): Record<string, BackupEngine> {
  return Object.fromEntries(
    sourcePaths.map((file) => [resolvePathViaExistingAncestorSync(file), readBackupEngine(file)]),
  );
}
