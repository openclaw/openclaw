import type { BigIntStats } from "node:fs";
import type { RetainedOperation } from "@openclaw/worker-runtime/lifecycle";
import type { SqliteFileContent } from "./sqlite-snapshot-file.js";

export type SqlitePrivateSnapshotFamily = { root: string; main: string; wal: string | null };

export type SqliteSnapshotDestination = string | { directory: string };

export type PreparedSqliteReadOnlyLocation = {
  cleanup: () => boolean;
  cleanupAsync: () => Promise<boolean>;
  location: string;
  cleanupRoot?: string;
  journalFreeContent?: SqliteFileContent & { identity: BigIntStats };
  privateFamily?: SqlitePrivateSnapshotFamily;
};

export type PreparedSqliteSnapshotSource = {
  sourcePath: string;
  prepared: PreparedSqliteReadOnlyLocation;
  family: SqlitePrivateSnapshotFamily;
};

export type AsyncPreparedSqliteReadOnlyLocation = Omit<PreparedSqliteReadOnlyLocation, "cleanup">;

export type RetainedPreparedSqliteReadOnlyLocation = AsyncPreparedSqliteReadOnlyLocation & {
  startCleanup(): RetainedOperation<boolean>;
};

export type RetainedSqliteSnapshotPreparation =
  RetainedOperation<RetainedPreparedSqliteReadOnlyLocation> & {
    startClose(): RetainedOperation<void>;
  };
