import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { readOnlyOpenWouldCreateSqliteSidecars } from "../infra/sqlite-files.js";
import { inspectSqliteIndexCorruption } from "../infra/sqlite-index-schema.js";
import {
  assertSqliteIntegrity,
  isTerminalSqliteIntegrityError,
  SqliteRepairableForeignKeyError,
  type SqliteIntegrityCheckOptions,
} from "../infra/sqlite-integrity.js";
import { hasUpdateDoctorMigrationCapture } from "../infra/update-doctor-migration-context.js";
import { isArtifactPreservingStateRead } from "./artifact-preserving-state-reads.js";
import { readOpenClawDatabaseQuarantineFailure } from "./openclaw-quarantine-store.js";
import { openClawStateDatabaseCache } from "./openclaw-state-db-cache.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import { hasDanglingSkillWorkshopCollectionReviewIndex } from "./openclaw-state-db-doctor-schema.js";
import { isStatePostgres } from "./openclaw-state-db-engine.js";
import { hasOpenClawStatePermissionDrift } from "./openclaw-state-db-permissions.js";
import { assertCanonicalAgentDatabasesPrimaryKey } from "./openclaw-state-db-schema-repair.js";
import { readStateSchemaContentVersion } from "./openclaw-state-db-schema-version.js";
import { hasOrphanTaskDeliveryRows } from "./openclaw-state-db-task-delivery-recovery-preservation.js";
import { resolveDatabasePath } from "./openclaw-state-db.paths.js";
import { resolveSchemaMigrationIntegrityCheck } from "./schema-migration-backup-scope.js";

export function hasRecordedStateDatabaseDamage(pathname: string, env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    openClawStateDatabaseCache.getOpenClawStateDatabaseRecordedFailure(pathname) ||
    readOpenClawDatabaseQuarantineFailure("state", pathname, { env, fresh: true }),
  );
}

export function classifyStateDatabaseIntegrity(
  database: DatabaseSync,
  pathname: string,
  integrity: SqliteIntegrityCheckOptions,
): "verified" | "corrupt" | "foreign-key" {
  try {
    assertSqliteIntegrity(database, pathname, integrity);
    return "verified";
  } catch (error) {
    if (error instanceof Error && isTerminalSqliteIntegrityError(error)) {
      return "corrupt";
    }
    if (error instanceof SqliteRepairableForeignKeyError) {
      return "foreign-key";
    }
    throw error;
  }
}

export function checkOpenClawStateDatabaseRepairPending(options: {
  env: NodeJS.ProcessEnv;
  integrityCheck: "quick" | "full" | undefined;
}): "work" | "none" | "undecidable" {
  if (isStatePostgres() || hasUpdateDoctorMigrationCapture() || isArtifactPreservingStateRead()) {
    return "undecidable";
  }
  const pathname = resolveDatabasePath({ env: options.env });
  if (!existsSync(pathname)) {
    return "none";
  }
  if (
    hasOpenClawStatePermissionDrift(pathname, options.env) ||
    hasRecordedStateDatabaseDamage(pathname, options.env)
  ) {
    return "work";
  }
  if (readOnlyOpenWouldCreateSqliteSidecars(pathname)) {
    return "undecidable";
  }
  using database = openNodeSqliteDatabase(pathname, { readOnly: true });
  if (hasDanglingSkillWorkshopCollectionReviewIndex(database)) {
    return "work";
  }
  assertCanonicalAgentDatabasesPrimaryKey(database, pathname);
  const damaged =
    options.integrityCheck === "full"
      ? inspectSqliteIndexCorruption(database, pathname, {}).indexes.length > 0
      : options.integrityCheck === "quick" &&
        classifyStateDatabaseIntegrity(
          database,
          pathname,
          resolveSchemaMigrationIntegrityCheck(
            {
              kind: "state",
              foundVersion: readStateSchemaContentVersion(database),
              supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
            },
            "quick",
          ),
        ) === "corrupt";
  return damaged || hasOrphanTaskDeliveryRows(database) ? "work" : "none";
}
