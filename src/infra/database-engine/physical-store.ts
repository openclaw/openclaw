import { resolvePathViaExistingAncestorSync } from "../boundary-path.js";
import { runSqliteReadOnlyWorkerSync } from "../sqlite-readonly-worker.js";
import type { BackupEngine } from "./types.js";

export type { BackupEngine } from "./types.js";

/** Source opens and closes stay in a child to preserve the caller's live POSIX locks. */
export function readBackupEngine(sourcePath: string): BackupEngine {
  return runSqliteReadOnlyWorkerSync(sourcePath, undefined, "backup-engine");
}

/** Keys use the canonical spelling a backup worker compares against its inventory. */
export function readBackupEngines(sourcePaths: readonly string[]): Record<string, BackupEngine> {
  return Object.fromEntries(
    sourcePaths.map((file) => [resolvePathViaExistingAncestorSync(file), readBackupEngine(file)]),
  );
}
