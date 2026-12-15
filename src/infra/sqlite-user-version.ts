import type { DatabaseSync } from "node:sqlite";
import { compareReleaseVersions } from "../../scripts/lib/release-version.mjs";
import { OPENCLAW_DATABASE_SCHEMA_DOCS_URL } from "../state/openclaw-state-db-contract.js";
import { resolveRuntimeServiceCommit, VERSION } from "../version.js";
import { executeWithCachedStatement } from "./kysely-sync-cache-state.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import { isPostgresSqlConnection, type EngineConnection } from "./sql-connection.js";
import { normalizeSqliteNumber } from "./sqlite-number.js";
import { StartupMaintenanceRequiredError } from "./startup-maintenance-required.js";

const SQLITE_SCHEMA_VERSION_ERROR_NAME = "SqliteSchemaVersionError";
export type SqliteSchemaErrorContext = "runtime" | "doctor-maintenance";

export class SqliteSchemaVersionError extends StartupMaintenanceRequiredError {
  override name = SQLITE_SCHEMA_VERSION_ERROR_NAME;

  constructor(message: string) {
    super("newer-schema", message);
  }
}

export function isSqliteSchemaVersionError(error: unknown): error is Error {
  return (
    error instanceof SqliteSchemaVersionError ||
    (error instanceof Error && error.name === SQLITE_SCHEMA_VERSION_ERROR_NAME)
  );
}

export function readSqliteUserVersion(db: DatabaseSync): number {
  const row = executeWithCachedStatement(db, "PRAGMA user_version", [], (statement) =>
    statement.get(),
  );
  return Number(row?.user_version ?? 0);
}

export function readSqliteDataVersion(db: EngineConnection): number | undefined {
  if (isPostgresSqlConnection(db)) {
    return undefined;
  }
  const row = executeWithCachedStatement(db, "PRAGMA data_version", [], (statement) =>
    statement.get(),
  );
  const raw = row?.data_version;
  return typeof raw === "number" || typeof raw === "bigint"
    ? normalizeSqliteNumber(raw)
    : undefined;
}

export function readSqliteWriterAppVersion(database: EngineConnection): string | undefined {
  try {
    const row = executeWithCachedStatement(
      database,
      "SELECT app_version FROM schema_meta WHERE meta_key = 'primary' LIMIT 1",
      [],
      (statement) => statement.get(),
    );
    return typeof row?.app_version === "string" && row.app_version.length > 0
      ? row.app_version
      : undefined;
  } catch {
    return undefined;
  }
}

export function writeSqliteUserVersion(db: DatabaseSync, version: number): void {
  if (!Number.isInteger(version) || version < 0 || version > 2147483647) {
    throw new RangeError("SQLite user_version must be an integer from 0 through 2147483647.");
  }
  db.exec(`PRAGMA user_version = ${version}`);
}

export function describeRunningOpenClawBuild(): string {
  const commit = resolveRuntimeServiceCommit();
  const root = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  const identity = commit ? `OpenClaw ${VERSION} (${commit})` : `OpenClaw ${VERSION}`;
  return root ? `${identity} installed at ${root}` : identity;
}

export function isNewerSqliteWriterVersion(writerAppVersion: string | undefined): boolean {
  return (compareReleaseVersions(writerAppVersion ?? "", VERSION) ?? 0) > 0;
}

export function createNewerSqliteSchemaVersionError(
  databaseLabel: string,
  pathname: string,
  schemaVersion: number,
  supportedVersion: number,
  writerAppVersion?: string,
  context: SqliteSchemaErrorContext = "runtime",
): Error {
  const newerWriter = isNewerSqliteWriterVersion(writerAppVersion);
  const writerDetail = newerWriter
    ? `; it is newer than this Gateway (${VERSION}).`
    : context === "runtime"
      ? "; run openclaw doctor --fix to inspect this database."
      : ".";
  return new SqliteSchemaVersionError(
    "This OpenClaw build cannot open your existing data.\n" +
      `${databaseLabel} ${pathname} uses newer schema version ${schemaVersion}; this build supports ${supportedVersion}.\n` +
      (writerAppVersion && (context === "runtime" || writerAppVersion !== VERSION)
        ? `It was written by OpenClaw ${writerAppVersion}${writerDetail}\n`
        : "") +
      `Refused by ${describeRunningOpenClawBuild()}.\n` +
      (newerWriter
        ? `Use the newer install that supports schema ${schemaVersion} or newer, or run openclaw update to update this Gateway service before restarting. To use an older build, restore your pre-update backup created with openclaw backup create.\n`
        : `Use a build that supports schema ${schemaVersion} or newer with this state directory. To use an older build, restore your pre-update backup created with openclaw backup create.\n`) +
      `See ${OPENCLAW_DATABASE_SCHEMA_DOCS_URL}.`,
  );
}
