import { existsSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { decideDoctorPendingFromLiveStores } from "../commands/doctor-live-store-pending.js";
import type { DoctorMaintenancePending } from "../commands/doctor-maintenance-pending.js";
import { resolveClientCredentialStorePath } from "../infra/client-credential-paths.js";
import { hasClientCredentialStoreRecoveryWork } from "../infra/client-credential-recovery-plan.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { findCanonicalSqliteIndexDrift } from "../infra/sqlite-index-schema.js";
import {
  assertSqliteSchemaTablesPresent,
  collectSqliteSchemaIssues,
  createSqliteTableContractReader,
  getCanonicalSqliteTableNames,
} from "../infra/sqlite-schema-contract.js";
import { readMainTableList } from "../infra/sqlite-strict.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { hasLegacyCronRunLogs } from "../infra/state-legacy-cron-presence.js";
import { hasPreJournalStateSchema } from "./agent-deletion-journal-history.js";
import { hasOpenClawDatabaseQuarantineClearWork } from "./openclaw-quarantine-store.js";
import { CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_DEFINITIONS } from "./openclaw-state-db-additive-columns.js";
import { hasCanonicalAuditEventsSchema } from "./openclaw-state-db-audit-migration.js";
import {
  DOCTOR_OWNED_STATE_TABLES,
  LAZY_ADDITIVE_STATE_TABLES,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-state-db-contract.js";
import { hasDanglingSkillWorkshopCollectionReviewIndex } from "./openclaw-state-db-doctor-schema.js";
import { isStatePostgres } from "./openclaw-state-db-engine.js";
import { assertCurrentStateRuntimeSchema } from "./openclaw-state-db-fast-path.js";
import { hasHistoricalImageReserveSnapshots } from "./openclaw-state-db-image-snapshot-migration.js";
import {
  hasAcpReplayEstimatedBytesWork,
  hasCronJobProjectionWork,
  hasDeliveryQueueBackfillWork,
  hasLegacySubagentExecutionPayloadWork,
  hasLegacySubagentRetainedResultWork,
  hasOperatorApprovalResolutionRefWork,
} from "./openclaw-state-db-legacy-backfills.js";
import { detectOperatorApprovalSchemaMigration } from "./openclaw-state-db-operator-approval-migration.js";
import { hasOpenClawStatePermissionDrift } from "./openclaw-state-db-permissions.js";
import {
  classifyStateDatabaseIntegrity,
  hasRecordedStateDatabaseDamage,
} from "./openclaw-state-db-repair-pending.js";
import { hasAdditiveStateSchemaRepairWork } from "./openclaw-state-db-schema-additive.js";
import { tableHasColumn } from "./openclaw-state-db-schema-helpers.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import {
  assertCanonicalAgentDatabasesPrimaryKey,
  assertCanonicalStateSchemaShape,
  LEGACY_STATE_TABLES,
} from "./openclaw-state-db-schema-repair.js";
import { needsPublicationDraftMigration } from "./openclaw-state-db-schema-v28-publication.js";
import { readStateSchemaContentVersion } from "./openclaw-state-db-schema-version.js";
import { needsSessionWatchCursorProvenanceMigration } from "./openclaw-state-db-session-watch-migration.js";
import { hasOrphanTaskDeliveryRows } from "./openclaw-state-db-task-delivery-recovery-preservation.js";
import { resolveDatabasePath, resolveQuarantineStorePath } from "./openclaw-state-db.paths.js";
import { hasCurrentStateSchemaVersionWork } from "./openclaw-state-schema-publication.js";
import { getOpenClawStateRuntimeSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import { resolveSchemaMigrationIntegrityCheck } from "./schema-migration-backup-scope.js";

type PlanRead = {
  db: DatabaseSync;
  pathname: string;
  env: NodeJS.ProcessEnv;
  integrityCheck: "quick" | "full";
  now: number;
};

function refuses(assertion: () => void): boolean {
  try {
    assertion();
    return false;
  } catch {
    return true;
  }
}

const STATE_SCHEMA_REPAIR_CONDITIONS: ReadonlyArray<{
  id: string;
  work(read: PlanRead): boolean;
}> = [
  {
    id: "registry-key",
    work: ({ db, pathname }) =>
      refuses(() => assertCanonicalAgentDatabasesPrimaryKey(db, pathname)),
  },
  {
    id: "schema-version",
    work: ({ db }) =>
      readSqliteUserVersion(db) !== OPENCLAW_STATE_SCHEMA_VERSION ||
      readStateSchemaContentVersion(db) !== OPENCLAW_STATE_SCHEMA_VERSION ||
      hasCurrentStateSchemaVersionWork(db),
  },
  {
    id: "integrity",
    work: ({ db, pathname, integrityCheck }) =>
      classifyStateDatabaseIntegrity(
        db,
        pathname,
        resolveSchemaMigrationIntegrityCheck(
          {
            kind: "state",
            foundVersion: OPENCLAW_STATE_SCHEMA_VERSION,
            supportedVersion: OPENCLAW_STATE_SCHEMA_VERSION,
          },
          integrityCheck,
        ),
      ) !== "verified",
  },
  {
    id: "quarantine-store",
    work: ({ pathname, env }) => hasOpenClawDatabaseQuarantineClearWork(pathname, env),
  },
  { id: "orphan-task-delivery", work: ({ db }) => hasOrphanTaskDeliveryRows(db) },
  {
    id: "client-credentials",
    work: ({ db, pathname, env }) =>
      hasClientCredentialStoreRecoveryWork(db, { path: pathname, env }),
  },
  { id: "historical-image-snapshots", work: ({ db }) => hasHistoricalImageReserveSnapshots(db) },
  {
    id: "required-tables",
    work: ({ db, pathname }) =>
      refuses(() =>
        assertSqliteSchemaTablesPresent(db, pathname, OPENCLAW_STATE_SCHEMA_SQL, {
          allowedMissingTables: [...LAZY_ADDITIVE_STATE_TABLES, ...DOCTOR_OWNED_STATE_TABLES],
        }),
      ),
  },
  {
    id: "legacy-tables",
    work: ({ db }) => LEGACY_STATE_TABLES.some((table) => tableExists(db, table)),
  },
  {
    id: "audit-and-approval-schema",
    work: ({ db, pathname }) =>
      !hasCanonicalAuditEventsSchema(db) ||
      detectOperatorApprovalSchemaMigration(db, pathname).length > 0 ||
      refuses(() => assertCanonicalStateSchemaShape(db, pathname)),
  },
  {
    id: "session-watch",
    work: ({ db }) => needsSessionWatchCursorProvenanceMigration(db, OPENCLAW_STATE_SCHEMA_VERSION),
  },
  { id: "publication-drafts", work: ({ db }) => needsPublicationDraftMigration(db) },
  { id: "additive-schema", work: ({ db }) => hasAdditiveStateSchemaRepairWork(db) },
  { id: "acp-replay-accounting", work: ({ db }) => hasAcpReplayEstimatedBytesWork(db) },
  { id: "cron-job-projection", work: ({ db }) => hasCronJobProjectionWork(db) },
  { id: "delivery-queue", work: ({ db, now }) => hasDeliveryQueueBackfillWork(db, now) },
  {
    id: "subagent-runs",
    work: ({ db }) =>
      hasLegacySubagentExecutionPayloadWork(db) || hasLegacySubagentRetainedResultWork(db),
  },
  { id: "operator-approval-refs", work: ({ db }) => hasOperatorApprovalResolutionRefWork(db) },
  { id: "legacy-cron-run-logs", work: ({ db }) => hasLegacyCronRunLogs(db) },
  {
    id: "canonical-catalog",
    work: ({ db }) => {
      const runtimeSchema = getOpenClawStateRuntimeSchema({
        includeVersionLazyAdditiveTables: false,
        includeAgentDeletionJournal: true,
      });
      const tables = new Map(readMainTableList(db).map((row) => [row.name, row]));
      const journalOptional = !hasPreJournalStateSchema(db);
      return (
        getCanonicalSqliteTableNames(runtimeSchema).some((name) => {
          const table = tables.get(name);
          return table
            ? Number(table.strict) !== 1
            : !(journalOptional && DOCTOR_OWNED_STATE_TABLES.some((owned) => owned === name));
        }) ||
        collectSqliteSchemaIssues(db, OPENCLAW_STATE_SCHEMA_SQL, {
          allowedMissingTables: [
            ...LAZY_ADDITIVE_STATE_TABLES,
            ...(journalOptional ? DOCTOR_OWNED_STATE_TABLES : []),
          ],
          allowedMissingColumns: CLAW_FIRST_USE_ADDITIVE_STATE_COLUMN_DEFINITIONS.map(
            ({ tableName, columnName }) => `${tableName}.${columnName}`,
          ),
          allowedMissingIndexes: tableHasColumn(db, "subagent_runs", "maintenance_protected")
            ? []
            : ["idx_subagent_runs_maintenance_protected"],
        }).length > 0
      );
    },
  },
  {
    id: "canonical-indexes",
    work: ({ db, pathname }) => {
      let drifted = false;
      const refused = refuses(() => {
        const allowMissingSubagentMaintenanceIndex = !tableHasColumn(
          db,
          "subagent_runs",
          "maintenance_protected",
        );
        drifted = findCanonicalSqliteIndexDrift(
          OPENCLAW_STATE_SCHEMA_SQL,
          pathname,
          createSqliteTableContractReader(db),
        ).some(
          (index) =>
            !(
              allowMissingSubagentMaintenanceIndex &&
              index.name === "idx_subagent_runs_maintenance_protected"
            ),
        );
      });
      return refused || drifted;
    },
  },
  {
    id: "runtime-schema",
    work: ({ db, pathname }) => refuses(() => assertCurrentStateRuntimeSchema(db, pathname)),
  },
];

export type OpenClawStateSchemaRepairPlan = {
  decision: DoctorMaintenancePending;
  conditions: Readonly<Record<string, DoctorMaintenancePending>>;
};

export async function planOpenClawStateDatabaseDoctorRepair(
  options: Parameters<typeof planRepair>[0],
): Promise<OpenClawStateSchemaRepairPlan> {
  try {
    return await planRepair(options);
  } catch {
    return { decision: "undecidable", conditions: {} };
  }
}

async function planRepair(options: {
  env: NodeJS.ProcessEnv;
  integrityCheck?: "quick" | "full";
  now?: number;
}): Promise<OpenClawStateSchemaRepairPlan> {
  if (isStatePostgres()) {
    return { decision: "undecidable", conditions: {} };
  }
  const env = options.env;
  const pathname = resolveDatabasePath({ env });
  if (!existsSync(pathname)) {
    return { decision: "none", conditions: {} };
  }
  if (hasOpenClawStatePermissionDrift(pathname, env)) {
    return { decision: "work", conditions: { permissions: "work" } };
  }
  const conditions: Record<string, DoctorMaintenancePending> = { permissions: "none" };
  const decision = await decideDoctorPendingFromLiveStores(
    [pathname, resolveQuarantineStorePath(env), resolveClientCredentialStorePath(env)],
    () => {
      conditions["recorded-damage"] = hasRecordedStateDatabaseDamage(pathname, env)
        ? "work"
        : "none";
      using db = openNodeSqliteDatabase(pathname, { readOnly: true });
      if (hasDanglingSkillWorkshopCollectionReviewIndex(db)) {
        conditions["catalog-readability"] = "work";
        return "work";
      }
      conditions["catalog-readability"] = "none";
      const read: PlanRead = {
        db,
        pathname,
        env,
        integrityCheck: options.integrityCheck ?? "quick",
        now: options.now ?? Date.now(),
      };
      for (const condition of STATE_SCHEMA_REPAIR_CONDITIONS) {
        try {
          conditions[condition.id] = condition.work(read) ? "work" : "none";
        } catch {
          conditions[condition.id] = "undecidable";
        }
      }
      const answers = Object.values(conditions);
      return answers.includes("undecidable")
        ? "undecidable"
        : answers.includes("work")
          ? "work"
          : "none";
    },
  );
  return { decision, conditions };
}
