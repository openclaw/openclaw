import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { z } from "zod";
import { sha256FileSync } from "../infra/crypto-digest.js";
import {
  ensureDurableDirectory,
  publishFileExclusive,
  requireDirectorySync,
} from "../infra/directory-durability.js";
import { hasErrnoCode } from "../infra/errno.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { createPrivateSqliteTempDirectorySync } from "../infra/sqlite-private-directory.js";

export type RecoveryReceipt = { releaseRoot: string; runId: string; kind: "prepared" | "startup" };

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const creatingSchema = z.object({
  run_id: z.string().min(1),
  kind: z.enum(["prepared", "startup"]),
  source_path: z.string().refine((value) => path.isAbsolute(value) && !value.includes("\0")),
  store_id: z.string().min(1),
  namespace: z.string().regex(/^restore_[a-f0-9]{32}$/u),
  database_identity: digest,
  anchor_sha256: digest,
  anchor_name: z.string(),
  stage: z.enum(["creating", "ready"]),
  retired: z.union([z.literal(0), z.literal(1)]),
});
export type CreatingClone = z.infer<typeof creatingSchema>;

export function directory(releaseRoot: string): string {
  return path.join(path.dirname(releaseRoot), ".postgres-recovery");
}

export function receiptFile(releaseRoot: string): string {
  return path.join(directory(releaseRoot), "receipts.sqlite");
}

function hash(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function cloneNamespaceComment(
  runId: string,
  storeId: string,
  namespace: string,
  databaseIdentity: string,
): string {
  return `openclaw:update-clone:${hash(Buffer.from(JSON.stringify([runId, storeId, namespace, databaseIdentity])))}`;
}

export function anchorName(sourcePath: string): string {
  return `${hash(Buffer.from(sourcePath))}.sqlite`;
}

export function assertReceiptRun(
  db: ReturnType<typeof openNodeSqliteDatabase>,
  runId: string,
): void {
  if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) {
    throw new Error("Unsupported prepared PostgreSQL recovery receipt");
  }
  const rows = db.prepare("SELECT run_id FROM recovery_run").all();
  if (rows.length !== 1 || rows[0]?.run_id !== runId) {
    throw new Error("Prepared PostgreSQL recovery receipt does not match this update run");
  }
}

export function initializeReceipt(
  db: ReturnType<typeof openNodeSqliteDatabase>,
  runId: string,
): void {
  db.exec(`PRAGMA journal_mode = DELETE;
    PRAGMA synchronous = EXTRA;
    BEGIN IMMEDIATE;
    PRAGMA user_version = 1;
    CREATE TABLE recovery_run (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      run_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE creating_postgres_recovery (
      namespace TEXT PRIMARY KEY, run_id TEXT NOT NULL, kind TEXT NOT NULL,
      source_path TEXT NOT NULL, store_id TEXT NOT NULL, database_identity TEXT NOT NULL,
      anchor_sha256 TEXT NOT NULL, anchor_name TEXT NOT NULL UNIQUE,
      stage TEXT NOT NULL DEFAULT 'creating' CHECK (stage IN ('creating', 'ready')),
      retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1))
    ) STRICT;
    CREATE TABLE prepared_postgres_recovery (
      run_id TEXT NOT NULL,
      source_path TEXT PRIMARY KEY,
      anchor_name TEXT NOT NULL UNIQUE,
      source_generation TEXT,
      owner_release TEXT,
      database_identity TEXT NOT NULL,
      image_generation TEXT,
      anchor_sha256 TEXT NOT NULL,
      published_anchor_sha256 TEXT,
      retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
      refresh_metadata INTEGER CHECK (refresh_metadata IN (0, 1))
    ) STRICT;
    CREATE TABLE published_postgres_recovery (
      run_id TEXT NOT NULL,
      source_path TEXT PRIMARY KEY,
      database_identity TEXT NOT NULL,
      anchor_sha256 TEXT NOT NULL,
      anchor_path TEXT NOT NULL,
      source_anchor_sha256 TEXT NOT NULL
    ) STRICT;
    CREATE TABLE replaced_postgres_recovery (
      run_id TEXT NOT NULL,
      source_path TEXT NOT NULL,
      anchor_name TEXT PRIMARY KEY,
      database_identity TEXT NOT NULL,
      anchor_sha256 TEXT NOT NULL,
      retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1))
    ) STRICT;`);
  db.prepare("INSERT INTO recovery_run (id, run_id) VALUES (1, ?)").run(runId);
  db.exec("COMMIT");
}

export function creatingAnchorName(
  kind: RecoveryReceipt["kind"],
  source: string,
  anchorDigest: string,
) {
  return kind === "prepared" ? anchorName(source) : `retained-${anchorDigest}.sqlite`;
}

function parseCreating(value: unknown, runId: string): CreatingClone {
  const row = creatingSchema.parse(value);
  if (
    row.run_id !== runId ||
    row.anchor_name !== creatingAnchorName(row.kind, row.source_path, row.anchor_sha256)
  ) {
    throw new Error("Creating PostgreSQL clone receipt does not match this update");
  }
  return row;
}

export function readCreatingClones(releaseRoot: string, runId: string): CreatingClone[] {
  if (!fs.lstatSync(receiptFile(releaseRoot), { throwIfNoEntry: false })) {
    return [];
  }
  using db = openExistingCloneReceipt({ releaseRoot, runId });
  return db
    .prepare("SELECT * FROM creating_postgres_recovery")
    .all()
    .map((row) => parseCreating(row, runId));
}

export function openExistingCloneReceipt({
  releaseRoot,
  runId,
}: {
  releaseRoot: string;
  runId: string;
}) {
  if (!fs.lstatSync(directory(releaseRoot)).isDirectory()) {
    throw new Error("Invalid PostgreSQL recovery directory");
  }
  const file = receiptFile(releaseRoot);
  const entry = fs.lstatSync(file);
  if (!entry.isFile() || entry.nlink !== 1) {
    throw new Error("Invalid PostgreSQL recovery receipt");
  }
  const db = openNodeSqliteDatabase(file);
  try {
    assertReceiptRun(db, runId);
    db.exec("PRAGMA synchronous = EXTRA");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function openCloneReceipt({ releaseRoot, runId }: RecoveryReceipt) {
  const root = directory(releaseRoot);
  let created: fs.BigIntStats | undefined;
  try {
    const directoryReceipt = await ensureDurableDirectory({
      directoryPath: root,
      mode: 0o700,
      create: async (dir) => {
        if ((await fs.promises.mkdir(dir, { mode: 0o700, recursive: true })) === dir) {
          created = fs.lstatSync(dir, { bigint: true });
        }
      },
    });
    requireDirectorySync(directoryReceipt.parentSync, "PostgreSQL recovery parent");
    if (!fs.lstatSync(root).isDirectory()) {
      throw new Error("Invalid PostgreSQL recovery directory");
    }
    const file = receiptFile(releaseRoot);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
      const temporary = createPrivateSqliteTempDirectorySync(
        path.dirname(root),
        ".postgres-receipt-",
      );
      try {
        const source = path.join(temporary, "receipts.sqlite");
        {
          using initialized = openNodeSqliteDatabase(source);
          initializeReceipt(initialized, runId);
          assertReceiptRun(initialized, runId);
        }
        const published = await publishFileExclusive({
          sourcePath: source,
          targetPath: file,
          expectedSourceIdentity: fs.lstatSync(source, { bigint: true }),
          strategy: "rename-noreplace",
        });
        requireDirectorySync(published.directorySync, "PostgreSQL recovery receipt directory");
      } finally {
        fs.rmSync(temporary, { recursive: true, force: true });
      }
    }
    return openExistingCloneReceipt({ releaseRoot, runId });
  } catch (error) {
    const current = created && fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
    if (created && current?.isDirectory() && sameFileIdentity(created, current)) {
      try {
        fs.rmdirSync(root);
      } catch (cleanupError) {
        if (
          !hasErrnoCode(cleanupError, "ENOENT") &&
          !hasErrnoCode(cleanupError, "ENOTEMPTY") &&
          !hasErrnoCode(cleanupError, "EEXIST")
        ) {
          throw new AggregateError(
            [error, cleanupError],
            "Failed to initialize and clean up the recovery receipt",
            { cause: cleanupError },
          );
        }
      }
    }
    throw error;
  }
}

export function recordCreatingClone(
  db: ReturnType<typeof openNodeSqliteDatabase>,
  runId: string,
  input: CreatingClone,
) {
  const row = parseCreating(input, runId);
  assertReceiptRun(db, runId);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`INSERT INTO creating_postgres_recovery
      (run_id, kind, source_path, store_id, namespace, database_identity, anchor_name, anchor_sha256)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      runId,
      row.kind,
      row.source_path,
      row.store_id,
      row.namespace,
      row.database_identity,
      row.anchor_name,
      row.anchor_sha256,
    );
    const stored = parseCreating(
      db.prepare("SELECT * FROM creating_postgres_recovery WHERE namespace = ?").get(row.namespace),
      runId,
    );
    if (!isDeepStrictEqual(row, stored)) {
      throw new Error("Creating PostgreSQL clone receipt changed before materialization");
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function recordStartupCloneCompleted(
  receipt: RecoveryReceipt,
  sourcePath: string,
  anchorPath: string,
  result: { namespace: string; databaseIdentity: string },
): void {
  const file = receiptFile(receipt.releaseRoot);
  if (!fs.lstatSync(file).isFile()) {
    throw new Error("Startup PostgreSQL clone receipt is missing or changed");
  }
  using db = openExistingCloneReceipt(receipt);
  const ready = db
    .prepare(`UPDATE creating_postgres_recovery SET stage = 'ready'
    WHERE kind = 'startup' AND run_id = ? AND source_path = ? AND database_identity = ?
      AND namespace = ? AND anchor_sha256 = ? AND retired = 0 AND stage = 'creating'`)
    .run(
      receipt.runId,
      sourcePath,
      result.databaseIdentity,
      result.namespace,
      sha256FileSync(anchorPath),
    );
  if (ready.changes !== 1) {
    throw new Error("Startup PostgreSQL clone receipt changed before publication");
  }
}
