import { requireNodeSqlite, resolveSqliteFilesystemPath } from "./node-sqlite.js";

export async function backupNodeSqliteDatabase(
  source: import("node:sqlite").DatabaseSync,
  targetPath: string,
  onProgress?: (progress: import("node:sqlite").BackupProgressInfo) => void,
): Promise<number> {
  const checkpoint = setInterval(() => {}, 100);
  try {
    const totalPages = await requireNodeSqlite().backup(
      source,
      resolveSqliteFilesystemPath(targetPath),
      {
        progress: onProgress,
      },
    );
    onProgress?.({ totalPages, remainingPages: 0 });
    return totalPages;
  } finally {
    clearInterval(checkpoint);
  }
}
