import type { BigIntStats } from "node:fs";
import type { BackupProgressInfo, DatabaseSync } from "node:sqlite";
import type { FileIdentityStat } from "@openclaw/fs-safe/advanced";
import type { SqliteIntegrityCheckOptions } from "./sqlite-integrity.js";
import type { PreparedSqliteSnapshotSource } from "./sqlite-readonly-location.types.js";
import type { SqliteFileContent } from "./sqlite-snapshot-file.js";

export type SqliteSnapshotValidator = (database: DatabaseSync, databaseLabel: string) => void;

type SqliteSnapshotStage =
  | "source-acquisition"
  | "source-integrity"
  | "online-copy"
  | "vacuum"
  | "hash"
  | "published-integrity";

export type SqliteSnapshotSourceIndex = {
  table: string;
  name: string;
  columns: readonly [string, string];
};

export type CreateVerifiedSqliteSnapshotOptions = {
  sourceIndex?: SqliteSnapshotSourceIndex;
  sourcePath: string;
  targetPath: string;
  sourceAcquisition?: {
    mode: "isolated-process";
    stagingRoot: string;
    preserveSourceArtifacts?: boolean;
    preparedSource?: PreparedSqliteSnapshotSource;
    cleanupFailure?: "warn";
  };
  onProgress?: (progress: BackupProgressInfo) => void;
  onStage?: (stage: SqliteSnapshotStage, phase: "start" | "done", bytes: number) => void;
  afterPublish?: (guard: PublishedSqliteFileGuard) => void;
  beforePublish?: () => void | Promise<void>;
  requireNonEmptySource?: boolean;
  preserveRowIds?: boolean;
  integrity?: SqliteIntegrityCheckOptions;
  transform?: (database: DatabaseSync) => void | Promise<void>;
  captureSource?: {
    stage: () => Promise<void>;
    validate: () => Promise<void>;
    captureSource: (begin: () => void, rollback: () => void) => Promise<void>;
  };
  validate?: SqliteSnapshotValidator;
  deferPublishedContentCheck?: boolean;
};

export type PublishedSqliteFileGuard = {
  assertTargetMatchesExpectedContent: (finalCheck?: () => void) => void;
  assertTargetUnchanged: (finalCheck?: () => void) => {
    stat: BigIntStats;
    content: SqliteFileContent;
  };
};

export type PublishVerifiedSqliteFileOptions = {
  replaceExisting?: {
    expectedIdentity: FileIdentityStat;
    expectedContent: SqliteFileContent;
    assertCustody: () => void;
  };
  sourceIdentity: FileIdentityStat;
  sourcePath: string;
  targetPath: string;
  expectedContent: SqliteFileContent;
  requireAtomicPublication?: boolean;
  beforePublish?: () => void | Promise<void>;
  validatePublished?: (publishedPath: string) => void | Promise<void>;
  afterPublish?: (guard: PublishedSqliteFileGuard) => void;
  beforeByteCopy?: (sizeBytes: number) => void | Promise<void>;
};

export type VerifiedSqliteSnapshot = SqliteFileContent & {
  path: string;
  userVersion: number;
  deferredContentCheck?: { identity: BigIntStats };
};
