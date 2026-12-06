import type { DatabaseSync } from "node:sqlite";
import { readGatewayOwnerLeaseFromDatabase } from "../infra/gateway-owner-lease.read.js";
import { isSqliteLockError } from "../infra/sqlite-error-diagnostics.js";
import { assertSqliteIntegrity } from "../infra/sqlite-integrity.js";
import { withSqlitePostCommitPublications } from "../infra/sqlite-post-commit.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import {
  assertSqliteSchemaContains,
  createSqliteTableContractReader,
  readSqliteSchemaCookie,
  type SqliteTableContractReader,
} from "../infra/sqlite-schema-contract.js";
import { throwSqliteSchemaMismatches } from "../infra/sqlite-schema-issues.js";
import { openSqliteReadOnlyDatabase } from "../infra/sqlite-snapshot-source.js";
import {
  runSqliteDeferredTransactionSync,
  runSqliteReadSnapshotSync,
} from "../infra/sqlite-transaction.js";
import { hasLegacyCronRunLogs } from "../infra/state-legacy-cron-presence.js";
import { readAgentDatabaseLeaseProvenance } from "./openclaw-agent-db-lease-provenance.js";
import {
  getStateRuntimeSchemaAdmission,
  publishStateRuntimeSchemaAdmission,
} from "./openclaw-state-db-admission.js";
import type { OpenClawStateIntegrityAdmission } from "./openclaw-state-db-async-lifecycle.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import { hasHistoricalImageReserveSnapshots } from "./openclaw-state-db-image-snapshot-migration.js";
import { assertOpenClawStateRuntimeIntegrity } from "./openclaw-state-db-integrity-admission.js";
import { assertOpenClawStateDatabaseForMaintenance } from "./openclaw-state-db-maintenance.js";
import { OpenClawStateDatabaseSchemaMigrationRequiredError } from "./openclaw-state-db-schema-migration-required.js";
import { assertCanonicalStateSchemaShape } from "./openclaw-state-db-schema-repair.js";
import {
  admitStateSchemaFacts,
  assertSupportedStateSchemaVersion,
  readStateSchemaContentVersion,
} from "./openclaw-state-db-schema-version.js";
import {
  findMissingLazyStateStartupColumn,
  STATE_RUNTIME_SCHEMA_COMPATIBILITY,
} from "./openclaw-state-schema-compatibility.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";

/** Inspect the current schema without migrating or repairing the source. */
export async function needsOpenClawStateDatabaseSchemaRepair(
  pathname: string,
  scope: "automatic" | "doctor" = "automatic",
  integrityCheck: "quick" | "full" = "quick",
): Promise<boolean> {
  resolveSqliteInspectionSignal()?.throwIfAborted();
  return inspectStateSchemaRepair(pathname, scope, integrityCheck);
}

function inspectStateSchemaRepair(
  pathname: string,
  scope: "automatic" | "doctor",
  integrityCheck: "quick" | "full",
): boolean {
  try {
    using database = openSqliteReadOnlyDatabase(pathname);
    return runSqliteReadSnapshotSync(database, () => {
      if (scope === "automatic" && getStateRuntimeSchemaAdmission(database)?.startupReady) {
        return false;
      }
      admitStateSchemaFacts(database, pathname);
      assertSupportedStateSchemaVersion(database, pathname);
      const needsRepair =
        readStateSchemaContentVersion(database) < OPENCLAW_STATE_SCHEMA_VERSION ||
        hasLegacyCronRunLogs(database) ||
        (scope === "doctor" && hasHistoricalImageReserveSnapshots(database));
      if (!needsRepair) {
        assertCurrentStateRuntimeSchema(database, pathname);
        if (scope === "doctor") {
          assertSqliteIntegrity(database, pathname, { check: integrityCheck });
        }
      }
      return needsRepair;
    });
  } catch (error) {
    if (isSqliteLockError(error)) {
      throw error;
    }
    // Preserve the repair path's existing diagnostics for unreadable or noncanonical databases.
    return true;
  }
}

export function assertCurrentStateRuntimeSchema(
  database: DatabaseSync,
  pathname: string,
  readTable: SqliteTableContractReader = createSqliteTableContractReader(database),
): void {
  const missing = findMissingLazyStateStartupColumn(readTable);
  if (missing) {
    throwSqliteSchemaMismatches(pathname, [
      "missing column " + missing.tableName + "." + missing.columnName,
    ]);
  }
  assertCanonicalStateSchemaShape(database, pathname);
  assertOpenClawStateDatabaseForMaintenance(database, { pathname }, readTable);
  assertSqliteSchemaContains(
    database,
    pathname,
    OPENCLAW_STATE_SCHEMA_SQL,
    STATE_RUNTIME_SCHEMA_COMPATIBILITY,
    readTable,
  );
}

/** Catalog presence is enough to refuse retired history without reading or rewriting its rows. */
export function assertNoLegacyStateRuntimeRepair(database: DatabaseSync, pathname: string): void {
  if (hasLegacyCronRunLogs(database)) {
    throw new OpenClawStateDatabaseSchemaMigrationRequiredError("legacy-cron-run-logs", pathname);
  }
}

export function isOpenClawStateSchemaFastPathEligible(
  database: DatabaseSync,
  pathname: string,
  integrity?: OpenClawStateIntegrityAdmission,
): boolean {
  const admitted = getStateRuntimeSchemaAdmission(database);
  if (admitted) {
    return admitted.startupReady;
  }
  let publishIntegrity: (() => void) | undefined;
  const eligible = withSqlitePostCommitPublications(database, () =>
    runSqliteDeferredTransactionSync(
      database,
      () => {
        const userVersion = assertSupportedStateSchemaVersion(database, pathname);
        if (readStateSchemaContentVersion(database) < OPENCLAW_STATE_SCHEMA_VERSION) {
          return false;
        }
        const schemaVersion = readSqliteSchemaCookie(database);
        if (typeof schemaVersion !== "number") {
          throw new Error(`Shared-state database ${pathname} schema version is unavailable.`);
        }
        // Repair must collect fresh facts after this read transaction ends.
        const readTable = createSqliteTableContractReader(database);
        assertCurrentStateRuntimeSchema(database, pathname, readTable);
        assertNoLegacyStateRuntimeRepair(database, pathname);
        const owner = readGatewayOwnerLeaseFromDatabase(database);
        const liveGatewayOwner =
          owner?.state === "live" &&
          owner.pid !== process.pid &&
          Boolean(owner.stateDatabaseProvenance) &&
          owner.stateDatabaseProvenance === readAgentDatabaseLeaseProvenance(pathname);
        // Trust the live Gateway's exact-file ownership; borrowers record no verification or seal.
        if (!liveGatewayOwner) {
          publishIntegrity = assertOpenClawStateRuntimeIntegrity(
            database,
            pathname,
            { schemaVersion, userVersion },
            integrity,
          );
        }
        return true;
      },
      { operationLabel: "state.admission.fast-path" },
    ),
  );
  publishIntegrity?.();
  if (eligible) {
    publishStateRuntimeSchemaAdmission(database, true);
  }
  return eligible;
}
