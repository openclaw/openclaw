import type { DatabaseSync } from "node:sqlite";
import { migrateMemoryIndexSourcesIdentity } from "../../packages/memory-host-sdk/src/host/memory-schema.js";
import { setSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { revokeSqliteDatabaseAdmissions } from "../infra/sqlite-database-admission.js";
import { repairCanonicalSqliteIndexes } from "../infra/sqlite-index-schema.js";
import {
  assertSqliteIntegrity,
  runSqliteIntegrityOperationSync,
  type SqliteIntegrityOperation,
} from "../infra/sqlite-integrity.js";
import {
  admitSqliteSchema,
  getAdmittedSqliteSchemaFacts,
  invalidateSqliteSchemaFacts,
  isSqliteSchemaAdmissionCold,
} from "../infra/sqlite-schema-facts.js";
import { migrateSqliteSchemaToStrictInTransaction } from "../infra/sqlite-strict.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { configureSqlitePreSchemaPragmas } from "../infra/sqlite-wal.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { assertAgentDeletionRecoveryAllowsMutation } from "./agent-deletion-journal-recovery.js";
import * as agentDeletion from "./agent-deletion-journal.js";
import {
  AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION,
  AGENT_ACTIVE_EVENT_FACTS_SQL,
} from "./openclaw-agent-active-event-facts-schema.js";
import { ensureOpenClawAgentBoardSchemaInTransaction } from "./openclaw-agent-board-schema.js";
import {
  ensureLegacySessionEntryValidityTriggers,
  migrateCanonicalSessionWriterValidation,
  seedCanonicalSessionValidationPending,
} from "./openclaw-agent-canonical-validation-migration.js";
import {
  adoptCanonicalSessionValidationSchema,
  canonicalSessionValidationSchemaSql,
} from "./openclaw-agent-canonical-validation-schema.js";
import { AGENT_COLD_ARCHIVE_CHUNKS_SQL } from "./openclaw-agent-cold-archive-chunks-schema.js";
import { migrateAgentColdNavigationInTransaction } from "./openclaw-agent-cold-navigation-schema.js";
import {
  migrateAgentContinuationLineageInTransaction,
  planContinuationLineageStep,
} from "./openclaw-agent-continuation-lineage-schema.js";
import {
  AGENT_CREATION_OPERATIONS_SCHEMA_VERSION,
  AGENT_CREATION_OPERATIONS_SQL,
} from "./openclaw-agent-creation-operations-schema.js";
import {
  AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION,
  AGENT_COLD_NAVIGATION_SCHEMA_VERSION,
  AGENT_INDEX_RETIREMENT_SCHEMA_VERSION,
  AGENT_MEDIA_SCHEMA_VERSION,
  AGENT_MEMORY_REVISION_SCHEMA_VERSION,
  AGENT_STORAGE_SCHEMA_VERSION,
  AGENT_JSON_PREDICATE_SCHEMA_VERSION,
  AGENT_OUTBOX_SEQUENCE_SCHEMA_VERSION,
  AGENT_WRITE_LAYOUT_SCHEMA_VERSION,
  AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION,
  CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION,
  CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  type OpenClawAgentDatabaseOptions,
} from "./openclaw-agent-db-contract.js";
import * as maintenanceAuthority from "./openclaw-agent-db-lease.js";
import { migrateOpenClawAgentSchema } from "./openclaw-agent-db-legacy-schema.js";
import * as maintenanceLease from "./openclaw-agent-db-maintenance-authority.js";
import { persistAgentSchemaMetadata } from "./openclaw-agent-db-metadata-write.js";
import { ensureOpenClawAgentDatabasePermissions } from "./openclaw-agent-db-permissions.js";
import { registerOpenClawAgentDatabase } from "./openclaw-agent-db-registry.js";
import {
  admitOpenClawAgentDatabaseSchema,
  agentDatabaseIntegrityBeforeMutationSteps,
} from "./openclaw-agent-db-schema-admission.js";
import {
  getOpenClawAgentMigrationSchema,
  assertExistingAgentSchemaOwner,
  assertOpenClawAgentCurrentRuntimeSchema,
  assertOpenClawAgentSchemaContains,
  assertSupportedAgentSchemaVersion,
  assertAgentSchemaVersion,
  finishAgentSchemaMigration,
  hasPendingMemoryChunkMetadataMigration,
  migrateMemoryChunkMetadataSchema,
  migrateRetiredAgentStateLeaseSchema,
  ensureSessionKeyContractSchemaInTransaction,
  ensureSessionReactionsSchemaInTransaction,
  readExistingAgentSchemaMeta,
  repairAndAssertOpenClawAgentV14SchemaForMigration,
  repairAndAssertOpenClawAgentV16Validity,
} from "./openclaw-agent-db-schema-helpers.js";
import { hasAgentDatabaseApplicationSchema } from "./openclaw-agent-db-schema-read.js";
import {
  backfillSessionConversations,
  assertSupportedAgentMigrationSchemas,
  ensureSessionAdditiveColumns,
  ensureSessionEntryValidityProjection,
  migrateConversationDeliveryTargetColumn,
  migrateSessionAccessVersionSteps,
  migrateSessionCreatorNamespaces,
  migrateSessionRecipientAuthorityInTransaction,
  migrateSessionTranscriptActiveProjection,
  migrateSessionTranscriptGenerations,
} from "./openclaw-agent-db-session-migrations.js";
import { migrateSessionNodesAndWindows } from "./openclaw-agent-db-session-nodes-migration.js";
import {
  isPersistentOpenClawAgentDatabasePath,
  resolveOpenClawAgentSqlitePath,
} from "./openclaw-agent-db.paths.js";
import { AGENT_INDEX_RETIREMENT_SQL } from "./openclaw-agent-index-retirement-migration.js";
import { migrateAgentJsonPredicatesInTransaction } from "./openclaw-agent-json-predicate-schema.js";
import { AGENT_MEMORY_REVISION_SQL } from "./openclaw-agent-memory-revision-migration.js";
import { migrateOutboxEnqueueSequenceInTransaction } from "./openclaw-agent-outbox-sequence-migration.js";
import { migrateSessionParticipantsSchema } from "./openclaw-agent-participants-migration.js";
import {
  AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION,
  migrateAgentPendingInputEndingsInTransaction,
} from "./openclaw-agent-pending-input-endings-schema.js";
import { interruptHistoricalPendingInputs } from "./openclaw-agent-pending-inputs-schema.js";
import { planRecipientAuthorityStep } from "./openclaw-agent-recipient-authority-schema.js";
import { migrateSessionEntrySnapshotsInTransaction } from "./openclaw-agent-session-snapshots-migration.js";
import {
  SESSION_ENTRY_SNAPSHOTS_SCHEMA_VERSION,
  withoutSessionEntrySnapshotsSchema,
} from "./openclaw-agent-session-snapshots-schema.js";
import {
  hasSessionWindowOrphans,
  repairSessionWindowOrphans,
  sessionWindowOrphansBlockMigration,
} from "./openclaw-agent-session-window-repair.js";
import { migrateAgentStorageInTransaction } from "./openclaw-agent-storage-migration.js";
import { withLegacyAgentStorageSchema } from "./openclaw-agent-storage-schema.js";
import {
  AGENT_TOOL_USAGE_SCHEMA_VERSION,
  AGENT_TOOL_USAGE_SQL,
} from "./openclaw-agent-tool-usage-schema.js";
import {
  migrateAgentTrajectoryStorageInTransaction,
  withoutTrajectoryPayloadColumns,
} from "./openclaw-agent-trajectory-storage-migration.js";
import { migrateAgentWriteLayoutInTransaction } from "./openclaw-agent-write-layout-migration.js";
import { readOpenClawDatabaseQuarantineFailure } from "./openclaw-quarantine-store.js";
import { agentReaderFloor } from "./openclaw-schema-versions.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { normalizeSqliteText } from "./openclaw-state-db-schema-repair.js";
import {
  OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
  runOpenClawStateWriteTransaction,
} from "./openclaw-state-db.js";
import { resolveSchemaMigrationIntegrityCheck } from "./schema-migration-backup-scope.js";
import { resolveSchemaMigrationIntegrityTables } from "./schema-migration-integrity-tables.js";

const agentDbLog = createSubsystemLogger("state/agent-db");

type AgentSchemaMutationGuard = <T>(run: () => T) => T;

function ensureAgentSchema(
  db: DatabaseSync,
  agentId: string,
  pathname: string,
  targetVersion = OPENCLAW_AGENT_SCHEMA_VERSION,
  withCommit: AgentSchemaMutationGuard = (run) => run(),
  onMigrationWarning?: (warning: string) => void,
  versionMigrationOnly = false,
  integrityCheck?: "quick" | "full",
): void {
  const warnings: string[] = [];
  const schemaSql = getOpenClawAgentMigrationSchema(targetVersion);
  const recordedVersion = readExistingAgentSchemaMeta(db)?.schemaVersion;
  if (
    typeof recordedVersion === "number" &&
    sessionWindowOrphansBlockMigration({
      foundVersion: recordedVersion,
      supportedVersion: targetVersion,
      versionMigrationOnly,
    }) &&
    hasSessionWindowOrphans(db)
  ) {
    // The migration validates session_windows; orphans move to a backup instead of blocking it.
    // Report the committed repair now: a later migration failure must not hide its backup.
    const changes = repairSessionWindowOrphans(
      db,
      pathname,
      () => {
        maintenanceLease.assertAgentDatabaseMaintenanceAuthority();
        assertExistingAgentSchemaOwner(readExistingAgentSchemaMeta(db), agentId, pathname);
      },
      integrityCheck !== undefined,
    );
    for (const change of changes) {
      const message = `Agent ${agentId}: ${change}`;
      agentDbLog.warn(message);
      onMigrationWarning?.(message);
    }
  }
  db.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = OFF;");
  let created = false;
  try {
    const mutate = () => {
      invalidateSqliteSchemaFacts(db);
      const metadata = readExistingAgentSchemaMeta(db);
      assertExistingAgentSchemaOwner(metadata, agentId, pathname);
      const previousVersion = assertSupportedAgentSchemaVersion(db, pathname);
      const migration = {
        kind: "agent" as const,
        foundVersion: previousVersion,
        supportedVersion: targetVersion,
        versionMigrationOnly,
      };
      const checkRebuiltTables = integrityCheck !== undefined;
      const isEmptyDatabase = previousVersion === 0 && !hasAgentDatabaseApplicationSchema(db);
      const schemaMigration =
        previousVersion < targetVersion && (previousVersion > 0 || metadata !== null);
      const identityMigration = targetVersion >= 18 && schemaMigration;
      if (identityMigration && metadata?.schemaVersion !== previousVersion) {
        throw new Error(
          `Agent schema markers disagree for ${pathname}; stop the Gateway and preserve the state directory. Restore a verified backup into a fresh directory with openclaw backup restore <archive.tar.gz> --target <fresh-directory>, or see https://docs.openclaw.ai/cli/update/repair-and-recovery#agent-schema-markers-disagree.`,
        );
      }
      if (previousVersion > targetVersion) {
        if (targetVersion === OPENCLAW_AGENT_SCHEMA_VERSION) {
          assertOpenClawAgentCurrentRuntimeSchema(db, { agentId, pathname });
          return;
        }
        throw new Error(
          `OpenClaw agent database ${pathname} uses schema version ${previousVersion}; expected at most ${targetVersion} for this migration.`,
        );
      }
      if (!isEmptyDatabase && previousVersion < targetVersion) {
        assertSupportedAgentMigrationSchemas(db, pathname, previousVersion);
      }
      const assertMigration = () => {
        if (!schemaMigration) {
          return;
        }
        if (identityMigration) {
          maintenanceLease.assertAgentDatabaseMaintenanceAuthority();
        }
        getOpenClawDatabaseMaintenanceScope()?.assertAgentSchemaMigration({
          agentId,
          path: pathname,
          foundVersion: previousVersion,
          supportedVersion: targetVersion,
        });
      };
      assertMigration();
      if (previousVersion < targetVersion) {
        interruptHistoricalPendingInputs(db, previousVersion);
      }
      if (isEmptyDatabase && targetVersion === OPENCLAW_AGENT_SCHEMA_VERSION) {
        db.exec(schemaSql);
        db.exec(`PRAGMA user_version = ${targetVersion};`);
        persistAgentSchemaMetadata(
          db,
          agentId,
          targetVersion,
          agentReaderFloor(undefined, targetVersion),
        );
        created = true;
        return;
      }
      const isLegacyForkV42WithRecipientAuthority =
        !isEmptyDatabase &&
        previousVersion === AGENT_TOOL_USAGE_SCHEMA_VERSION &&
        !tableExists(db, "agent_tool_usage") &&
        tableExists(db, "session_recipient_authority");
      const effectivePreviousVersion = isLegacyForkV42WithRecipientAuthority
        ? AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION
        : previousVersion;
      const crossesVersion = (version: number) =>
        !isEmptyDatabase && effectivePreviousVersion < version && targetVersion >= version;
      const requiresCanonicalWriterMigration = crossesVersion(
        CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION,
      );
      const requiresStorageMigration = crossesVersion(AGENT_STORAGE_SCHEMA_VERSION);
      const requiresSnapshotMigration = crossesVersion(SESSION_ENTRY_SNAPSHOTS_SCHEMA_VERSION);
      const requiresTrajectoryMigration = crossesVersion(AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION);
      // Continuation: historical step DDL leaves continuation lineage (51) and recipient authority (50) to their own steps.
      const lineageStep = planContinuationLineageStep(crossesVersion, schemaSql);
      const authorityStep = planRecipientAuthorityStep(crossesVersion, lineageStep.stepSchemaSql);
      const trajectorySchemaSql = requiresTrajectoryMigration
        ? withoutTrajectoryPayloadColumns(authorityStep.stepSchemaSql)
        : authorityStep.stepSchemaSql;
      const storageSchemaSql = requiresSnapshotMigration
        ? withoutSessionEntrySnapshotsSchema(trajectorySchemaSql)
        : trajectorySchemaSql;
      const migrationSchemaSql = requiresStorageMigration
        ? withLegacyAgentStorageSchema(storageSchemaSql, previousVersion)
        : storageSchemaSql;
      const finishStorageMigration = () => {
        if (requiresStorageMigration) {
          migrateAgentStorageInTransaction(db, storageSchemaSql, previousVersion, warnings);
        }
        if (requiresSnapshotMigration) {
          migrateSessionEntrySnapshotsInTransaction(db);
        }
        if (requiresCanonicalWriterMigration) {
          migrateCanonicalSessionWriterValidation(db);
        }
        if (crossesVersion(AGENT_JSON_PREDICATE_SCHEMA_VERSION)) {
          migrateAgentJsonPredicatesInTransaction(db);
        }
        if (
          previousVersion < AGENT_OUTBOX_SEQUENCE_SCHEMA_VERSION &&
          targetVersion >= AGENT_OUTBOX_SEQUENCE_SCHEMA_VERSION
        ) {
          const elapsedMs = migrateOutboxEnqueueSequenceInTransaction(db);
          if (elapsedMs !== null) {
            agentDbLog.info("agent outbox enqueue sequence rebuilt", {
              agentId,
              pathname,
              elapsedMs,
            });
          }
        }
        if (crossesVersion(AGENT_WRITE_LAYOUT_SCHEMA_VERSION)) {
          migrateAgentWriteLayoutInTransaction(db);
        }
        if (crossesVersion(AGENT_INDEX_RETIREMENT_SCHEMA_VERSION)) {
          db.exec(AGENT_INDEX_RETIREMENT_SQL);
        }
        if (requiresTrajectoryMigration) {
          migrateAgentTrajectoryStorageInTransaction(db);
        }
        if (crossesVersion(AGENT_MEMORY_REVISION_SCHEMA_VERSION)) {
          db.exec(AGENT_MEMORY_REVISION_SQL);
        }
        if (crossesVersion(AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION)) {
          db.exec(AGENT_COLD_ARCHIVE_CHUNKS_SQL);
        }
        if (crossesVersion(AGENT_COLD_NAVIGATION_SCHEMA_VERSION)) {
          migrateAgentColdNavigationInTransaction(db);
        }
        if (crossesVersion(AGENT_CREATION_OPERATIONS_SCHEMA_VERSION)) {
          db.exec(AGENT_CREATION_OPERATIONS_SQL);
        }
        if (crossesVersion(AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION)) {
          db.exec(AGENT_ACTIVE_EVENT_FACTS_SQL);
        }
        if (crossesVersion(AGENT_TOOL_USAGE_SCHEMA_VERSION)) {
          db.exec(AGENT_TOOL_USAGE_SQL);
        }
        if (crossesVersion(AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION)) {
          migrateAgentPendingInputEndingsInTransaction(db);
        }
        migrateSessionAccessVersionSteps(db, crossesVersion);
        // Continuation's recipient authority (50) follows every upstream step.
        if (authorityStep.required) {
          migrateSessionRecipientAuthorityInTransaction(db);
        }
        if (lineageStep.required) {
          migrateAgentContinuationLineageInTransaction(db);
        }
        if (previousVersion < CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION) {
          repairCanonicalSqliteIndexes(db, pathname, schemaSql, { checkRebuiltTables });
        }
        finishAgentSchemaMigration(
          db,
          agentId,
          pathname,
          targetVersion,
          schemaSql,
          identityMigration,
          assertMigration,
          {
            // A requested check verifies the tables this migration rewrote.
            tables:
              schemaMigration && integrityCheck
                ? resolveSchemaMigrationIntegrityTables(migration)
                : undefined,
            foreignKeyTables:
              identityMigration && integrityCheck !== "full" && previousVersion > 0
                ? resolveSchemaMigrationIntegrityTables(migration).filter((table) =>
                    tableExists(db, table),
                  )
                : undefined,
          },
        );
      };
      if (
        previousVersion >= CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION &&
        previousVersion < targetVersion
      ) {
        assertAgentSchemaVersion(
          db,
          { agentId, pathname, version: previousVersion },
          getOpenClawAgentMigrationSchema(effectivePreviousVersion),
        );
        if (!versionMigrationOnly) {
          ensureSessionAdditiveColumns(db);
        }
        finishStorageMigration();
        return;
      }
      if (
        previousVersion < targetVersion &&
        previousVersion >= CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION - 1 &&
        previousVersion < CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION &&
        targetVersion >= CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION
      ) {
        if (previousVersion >= CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION) {
          migrateRetiredAgentStateLeaseSchema(db, pathname, targetVersion);
          ensureSessionAdditiveColumns(db);
          ensureSessionEntryValidityProjection(db);
          ensureLegacySessionEntryValidityTriggers(db);
          ensureSessionKeyContractSchemaInTransaction(db);
          if (hasPendingMemoryChunkMetadataMigration(db)) {
            migrateMemoryChunkMetadataSchema(db);
          }
        }
        const previousSchema = getOpenClawAgentMigrationSchema(previousVersion);
        repairCanonicalSqliteIndexes(db, pathname, previousSchema, { checkRebuiltTables });
        assertAgentSchemaVersion(
          db,
          { agentId, pathname, version: previousVersion },
          previousSchema,
        );
        if (previousVersion < CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION) {
          db.exec(canonicalSessionValidationSchemaSql(migrationSchemaSql));
          if (!requiresCanonicalWriterMigration) {
            seedCanonicalSessionValidationPending(db);
          }
        }
        finishStorageMigration();
        return;
      }
      if (previousVersion === AGENT_MEDIA_SCHEMA_VERSION) {
        ensureSessionAdditiveColumns(db);
        ensureLegacySessionEntryValidityTriggers(db);
        if (integrityCheck) {
          assertSqliteIntegrity(
            db,
            pathname,
            resolveSchemaMigrationIntegrityCheck(migration, integrityCheck),
          );
        }
        migrateMemoryChunkMetadataSchema(db);
        assertOpenClawAgentSchemaContains(
          db,
          pathname,
          getOpenClawAgentMigrationSchema(previousVersion),
          "legacy",
          true,
        );
      }
      migrateRetiredAgentStateLeaseSchema(db, pathname, targetVersion);
      if (previousVersion === targetVersion) {
        ensureSessionAdditiveColumns(db);
        ensureSessionEntryValidityProjection(db);
        ensureSessionKeyContractSchemaInTransaction(db);
        ensureSessionReactionsSchemaInTransaction(db);
        if (hasPendingMemoryChunkMetadataMigration(db)) {
          migrateMemoryChunkMetadataSchema(db);
          db.exec(schemaSql);
        }
        repairCanonicalSqliteIndexes(db, pathname, schemaSql, { checkRebuiltTables });
        if (previousVersion === 16) {
          repairAndAssertOpenClawAgentV16Validity(db, pathname, schemaSql);
        }
        persistAgentSchemaMetadata(
          db,
          agentId,
          targetVersion,
          agentReaderFloor(
            { version: previousVersion, minReader: metadata?.minReader },
            targetVersion,
          ),
        );
        assertAgentSchemaVersion(db, { agentId, pathname, version: targetVersion }, schemaSql);
        maintenanceAuthority.assertAgentDatabaseMaintenanceAuthorityIfPresent();
        return;
      } else if (previousVersion === 14) {
        repairAndAssertOpenClawAgentV14SchemaForMigration(db, { agentId, pathname });
      }
      maintenanceAuthority.renewAgentDatabaseMaintenanceAuthorityIfPresent();
      migrateMemoryIndexSourcesIdentity(db);
      migrateOpenClawAgentSchema(db);
      migrateConversationDeliveryTargetColumn(db);
      if (previousVersion < 11) {
        backfillSessionConversations(db);
      }
      migrateSessionNodesAndWindows(db, previousVersion);
      maintenanceAuthority.renewAgentDatabaseMaintenanceAuthorityIfPresent();
      ensureSessionAdditiveColumns(db);
      // Structure-gated rather than version-gated: some databases already marked
      // 18 retain the legacy actor_type key. The rebuild returns once
      // identity_namespace exists.
      if (targetVersion >= 18) {
        migrateSessionParticipantsSchema(db, pathname);
      }
      if (targetVersion >= 19) {
        migrateSessionCreatorNamespaces(db, previousVersion);
      }
      ensureSessionEntryValidityProjection(db);
      maintenanceAuthority.renewAgentDatabaseMaintenanceAuthorityIfPresent();
      db.exec(migrationSchemaSql);
      if (previousVersion !== AGENT_MEDIA_SCHEMA_VERSION) {
        migrateMemoryChunkMetadataSchema(db);
      }
      if (previousVersion < targetVersion) {
        ensureOpenClawAgentBoardSchemaInTransaction(db);
      }
      migrateSessionTranscriptGenerations(db, previousVersion);
      migrateSessionTranscriptActiveProjection(db, previousVersion);
      if (previousVersion < 11) {
        migrateSqliteSchemaToStrictInTransaction(db, migrationSchemaSql, {
          databaseLabel: pathname,
          integrityCheck,
        });
      }
      if (
        previousVersion < CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION &&
        targetVersion >= CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION &&
        !requiresCanonicalWriterMigration
      ) {
        seedCanonicalSessionValidationPending(db);
      }
      finishStorageMigration();
    };
    runSqliteImmediateTransactionSync(db, mutate, {
      databaseLabel: pathname,
      operationLabel: "agent.schema.ensure",
      withCommit,
    });
  } finally {
    if (db.isOpen) {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
  if (created && (isSqliteSchemaAdmissionCold(db) || getAdmittedSqliteSchemaFacts(db))) {
    admitSqliteSchema(db);
    adoptCanonicalSessionValidationSchema(db);
  }
  for (const warning of warnings) {
    const message = `Agent ${agentId}: ${warning}`;
    agentDbLog.warn(message);
    onMigrationWarning?.(message);
  }
}

export function ensureOpenClawAgentDatabaseSchema(
  db: DatabaseSync,
  options: Parameters<typeof ensureOpenClawAgentDatabaseSchemaSteps>[1],
): void {
  runSqliteIntegrityOperationSync(ensureOpenClawAgentDatabaseSchemaSteps(db, options));
}

export function* ensureOpenClawAgentDatabaseSchemaSteps(
  db: DatabaseSync,
  options: OpenClawAgentDatabaseOptions & {
    register?: boolean;
    onMigrationWarning?: (warning: string) => void;
    versionMigrationOnly?: boolean;
    integrityCheck?: "quick" | "full";
  },
): SqliteIntegrityOperation<void> {
  const agentId = normalizeAgentId(options.agentId);
  const databaseOptions = { ...options, agentId };
  const pathname = db.location() ?? resolveOpenClawAgentSqlitePath(databaseOptions);
  if (!options.versionMigrationOnly) {
    revokeSqliteDatabaseAdmissions(db);
  }
  const foundVersion = readSqliteUserVersion(db);
  // Without a requested check, a store recorded as damaged waits for checked Doctor recovery
  // before any migration write, including text normalization.
  const quarantined =
    !options.integrityCheck &&
    foundVersion > 0 &&
    foundVersion < OPENCLAW_AGENT_SCHEMA_VERSION &&
    readOpenClawDatabaseQuarantineFailure("agent", pathname, {
      env: databaseOptions.env,
      fresh: true,
    });
  if (quarantined) {
    throw quarantined;
  }
  if (
    getOpenClawDatabaseMaintenanceScope()?.ownsSchemaMaintenance &&
    maintenanceLease.agentDatabaseMaintenanceAuthority.getStore()
  ) {
    const normalizationVersion = readSqliteUserVersion(db);
    if (normalizationVersion > 0 && normalizationVersion < OPENCLAW_AGENT_SCHEMA_VERSION) {
      maintenanceLease.assertAgentDatabaseMaintenanceAuthority();
      normalizeSqliteText(db);
    }
  }
  assertExistingAgentSchemaOwner(readExistingAgentSchemaMeta(db), agentId, pathname);
  const version = assertSupportedAgentSchemaVersion(db, pathname);
  if (version < OPENCLAW_AGENT_SCHEMA_VERSION) {
    assertSupportedAgentMigrationSchemas(db, pathname, version);
  }
  const deletionFence =
    databaseOptions.register === true &&
    isPersistentOpenClawAgentDatabasePath(pathname, databaseOptions.env)
      ? agentDeletion.prepareAgentDeletionPathFence(
          { agentId, path: pathname },
          { env: databaseOptions.env },
          "maintenance",
        )
      : undefined;
  const withRegistrationFence = <T>(run: () => T): T => {
    if (!deletionFence) {
      return run();
    }
    return runOpenClawStateWriteTransaction(
      (database) => {
        const leaseFence = maintenanceLease.agentDatabaseMaintenanceAuthority
          .getStore()
          ?.authority.holdWriteFence?.(database.db);
        assertAgentDeletionRecoveryAllowsMutation(database, pathname);
        agentDeletion.assertAgentDeletionPathFence(database, deletionFence);
        const result = run();
        const warning = leaseFence?.renew();
        if (warning) {
          const message = `Agent ${agentId}: ${warning}`;
          agentDbLog.warn(message);
          options.onMigrationWarning?.(message);
        }
        return result;
      },
      { env: databaseOptions.env, initializationAgentPaths: [pathname] },
    );
  };
  withRegistrationFence(() => undefined);
  if (db.location() && !options.versionMigrationOnly) {
    maintenanceAuthority.invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  }
  ensureOpenClawAgentDatabasePermissions(pathname, databaseOptions);
  setSqliteBusyTimeout(db, OPENCLAW_SQLITE_BUSY_TIMEOUT_MS);
  assertSupportedAgentSchemaVersion(db, pathname);
  assertExistingAgentSchemaOwner(readExistingAgentSchemaMeta(db), agentId, pathname);
  const withIntegrityMutation: AgentSchemaMutationGuard = (run) =>
    deletionFence
      ? runSqliteImmediateTransactionSync(db, run, {
          databaseLabel: pathname,
          operationLabel: "agent.schema.integrity",
          withCommit: withRegistrationFence,
        })
      : run();
  if (!options.versionMigrationOnly && readSqliteUserVersion(db) !== AGENT_MEDIA_SCHEMA_VERSION) {
    const integrity = agentDatabaseIntegrityBeforeMutationSteps(db, agentId, pathname, {
      integrityCheck: options.integrityCheck,
    });
    try {
      let step = withIntegrityMutation(() => integrity.next());
      while (!step.done) {
        let failure: { error: unknown } | undefined;
        try {
          yield step.value;
        } catch (error) {
          failure = { error };
        }
        step = withIntegrityMutation(() =>
          failure ? integrity.throw(failure.error) : integrity.next(),
        );
      }
    } finally {
      integrity.return(false);
    }
  }
  configureSqlitePreSchemaPragmas(db, { busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS });
  ensureAgentSchema(
    db,
    agentId,
    pathname,
    OPENCLAW_AGENT_SCHEMA_VERSION,
    withRegistrationFence,
    options.onMigrationWarning,
    options.versionMigrationOnly,
    options.integrityCheck,
  );
  if (options.versionMigrationOnly) {
    return;
  }
  ensureOpenClawAgentDatabasePermissions(pathname, databaseOptions);
  const admittedDb = admitOpenClawAgentDatabaseSchema(db, { agentId, path: pathname });
  if (databaseOptions.register === true) {
    registerOpenClawAgentDatabase({
      agentId,
      path: pathname,
      env: options.env,
      admittedDb,
      schemaVersion: readSqliteUserVersion(db),
    });
  }
}

export { ensureAgentSchema as ensureOpenClawAgentSchema };
