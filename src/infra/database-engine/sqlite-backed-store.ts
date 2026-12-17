import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { enableNodeSqliteKyselyStatementCache } from "../kysely-sync-cache-state.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import type { PostgresSqlConnection } from "../sql-connection.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../sqlite-schema-facts.js";
import { configureSqliteConnectionPragmas } from "../sqlite-wal.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import type { DatabaseEngineInput } from "./config.js";
import type { EngineConnection, StoreSchema } from "./contract.js";
import { openEngineStore } from "./open.js";

const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const SQLITE_DIR_MODE = 0o700;
const SQLITE_FILE_MODE = 0o600;

export type OpenSqliteBackedEngineStoreOptions = {
  dbPath: string;
  schema: StoreSchema;
  input?: DatabaseEngineInput;
  /** Label used in SQLite catalog admission error messages (e.g. `"Logbook"`). */
  storeLabel: string;
  /** Label forwarded to `configureSqliteConnectionPragmas` (defaults to `storeLabel`). */
  databaseLabel?: string;
  busyTimeoutMs?: number;
  checkpointIntervalMs?: number;
  /** Pre-create the DB file (0o600) and harden directory (0o700) plus DB/WAL/SHM/journal files (0o600). */
  hardenFiles?: boolean;
  /** Enable the node:sqlite Kysely prepared-statement cache on the anchor handle. */
  enableKyselyStatementCache?: boolean;
  /** Register the sync close handle before store admission; caller owns close on failure when provided. */
  retainClose?: (close: () => void) => void;
  admitPostgres?: (db: PostgresSqlConnection, fresh: boolean) => void;
  openSqlite: (anchor: DatabaseSync) => void;
  /** Await WAL maintenance timer stop before closing connections. */
  asyncStop?: boolean;
};

function chmodIfExists(targetPath: string, mode: number): void {
  try {
    fs.chmodSync(targetPath, mode);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

function hardenSqliteDatabaseFiles(dbPath: string): void {
  chmodIfExists(path.dirname(dbPath), SQLITE_DIR_MODE);
  chmodIfExists(dbPath, SQLITE_FILE_MODE);
  chmodIfExists(`${dbPath}-wal`, SQLITE_FILE_MODE);
  chmodIfExists(`${dbPath}-shm`, SQLITE_FILE_MODE);
  chmodIfExists(`${dbPath}-journal`, SQLITE_FILE_MODE);
}

/**
 * Opens a dual-engine store anchored by a local SQLite database file, handling directory
 * creation, optional 0o600/0o700 file hardening, SQLite catalog admission, WAL pragma setup,
 * and nested error-rollback / idempotent teardown.
 */
export function openSqliteBackedEngineStore(
  options: OpenSqliteBackedEngineStoreOptions & { asyncStop: true },
): { db: EngineConnection; close: () => Promise<void> };
export function openSqliteBackedEngineStore(
  options: OpenSqliteBackedEngineStoreOptions & { asyncStop?: false },
): { db: EngineConnection; close: () => void };
export function openSqliteBackedEngineStore(options: OpenSqliteBackedEngineStoreOptions): {
  db: EngineConnection;
  close: () => void | Promise<void>;
} {
  const dir = path.dirname(options.dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: SQLITE_DIR_MODE });
  if (options.hardenFiles) {
    chmodIfExists(dir, SQLITE_DIR_MODE);
    if (!fs.existsSync(options.dbPath)) {
      fs.closeSync(fs.openSync(options.dbPath, "a", SQLITE_FILE_MODE));
    }
  }
  const anchor = openNodeSqliteDatabase(options.dbPath);
  let selected: EngineConnection | undefined;
  let maintenance: ReturnType<typeof configureSqliteConnectionPragmas> | undefined;
  let selectedClosed = false;
  let maintenanceClosed = false;
  let anchorClosed = false;
  const closeSync = () => {
    try {
      try {
        if (!selectedClosed && selected && selected !== anchor) {
          selectedClosed = true;
          selected.close();
        }
      } finally {
        if (!maintenanceClosed) {
          maintenanceClosed = true;
          maintenance?.close();
        }
      }
    } finally {
      if (!anchorClosed) {
        anchorClosed = true;
        anchor.close();
      }
    }
  };
  try {
    if (!options.hardenFiles) {
      // WAL/SHM sidecars inherit the main DB file's permissions.
      fs.chmodSync(options.dbPath, SQLITE_FILE_MODE);
    }
    options.retainClose?.(closeSync);
    if (options.enableKyselyStatementCache) {
      enableNodeSqliteKyselyStatementCache(anchor);
    }
    selected = withEngineStoreAdmission(() =>
      openEngineStore({
        anchor,
        input: options.input,
        schema: options.schema,
        ...(options.admitPostgres ? { admitPostgres: options.admitPostgres } : {}),
        inspectSqlite: () => {
          admitSqliteSchema(anchor);
          const facts = getAdmittedSqliteSchemaFacts(anchor);
          if (!facts) {
            throw new Error(`${options.storeLabel} SQLite catalog admission is unavailable`);
          }
          return {
            hasEngineAnchor: facts.tables.has("openclaw_engine_anchor"),
            hasExistingData:
              [...facts.tables].some(
                (name) => name !== "openclaw_engine_anchor" && !name.startsWith("sqlite_"),
              ) ||
              facts.views.size > 0 ||
              facts.triggers.size > 0,
          };
        },
        prepareAnchor: () => {
          maintenance = configureSqliteConnectionPragmas(anchor, {
            busyTimeoutMs: options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
            ...(options.checkpointIntervalMs !== undefined
              ? { checkpointIntervalMs: options.checkpointIntervalMs }
              : {}),
            databaseLabel: options.databaseLabel ?? options.storeLabel,
            databasePath: options.dbPath,
            foreignKeys: true,
            synchronous: "NORMAL",
          });
        },
        openSqlite: () => options.openSqlite(anchor),
      }),
    );
    if (options.hardenFiles) {
      hardenSqliteDatabaseFiles(options.dbPath);
    }
    if (options.asyncStop) {
      return {
        db: selected,
        async close() {
          await maintenance?.stop();
          closeSync();
        },
      };
    }
    return { db: selected, close: closeSync };
  } catch (error) {
    if (!options.retainClose) {
      closeSync();
    }
    throw error;
  }
}
