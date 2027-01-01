import type { DatabaseSync } from "node:sqlite";
import {
  clearNodeSqliteKyselyCacheForDatabase,
  enableNodeSqliteKyselyStatementCache,
} from "../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { repairDoctorSqliteIndexCorruptionAsync } from "../infra/sqlite-index-recovery.js";
import { runSqliteIntegrityOperationInWorker } from "../infra/sqlite-integrity-operation.js";
import { configureSqliteMaintenanceCache } from "../infra/sqlite-maintenance-cache.js";
import { invalidateSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { SqliteSchemaMismatchError } from "../infra/sqlite-schema-issues.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { getAgentDeletionDatabaseCleanup } from "./agent-deletion-cleanup.js";
import {
  AGENT_MEDIA_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
} from "./openclaw-agent-db-contract.js";
import { invalidateOpenClawAgentDatabaseIntegrityBeforeMutation } from "./openclaw-agent-db-lease.js";
import { assertAgentDatabaseMaintenanceAuthority } from "./openclaw-agent-db-maintenance-authority.js";
import {
  assertExistingAgentSchemaOwner,
  assertOpenClawAgentSchemaContains,
  assertSupportedAgentSchemaVersion,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-schema-helpers.js";
import { ensureOpenClawAgentDatabaseSchemaSteps } from "./openclaw-agent-db-schema.js";
import { AGENT_FTS_SCHEMAS } from "./openclaw-agent-fts-schema.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db.js";
import type { OpenClawStateLeaseContext } from "./openclaw-state-lease.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-maintenance-context.js";

const agentDbLog = createSubsystemLogger("state/agent-db");

export function assertOpenClawAgentDatabaseOwner(
  database: DatabaseSync,
  options: { agentId: string; pathname: string },
): NonNullable<ReturnType<typeof readExistingAgentSchemaMeta>> {
  invalidateSqliteSchemaFacts(database);
  const agentId = normalizeAgentId(options.agentId);
  const metadata = readExistingAgentSchemaMeta(database);
  if (!metadata) {
    throw new SqliteSchemaMismatchError(
      `OpenClaw agent database ${options.pathname} has no schema ownership metadata. Run openclaw doctor --fix to inspect and repair its ownership.`,
    );
  }
  assertExistingAgentSchemaOwner(metadata, agentId, options.pathname);
  if (metadata.agentId !== agentId) {
    throw new SqliteSchemaMismatchError(
      `OpenClaw agent database ${options.pathname} belongs to agent ${metadata.agentId}; requested agent ${agentId}.`,
    );
  }
  return metadata;
}

export function assertOpenClawAgentDatabaseForMaintenance(
  database: DatabaseSync,
  options: { agentId: string; pathname: string; allowStartupIndexRepair?: boolean },
): boolean {
  const metadata = assertOpenClawAgentDatabaseOwner(database, options);

  const userVersion = assertSupportedAgentSchemaVersion(database, options.pathname);
  if (userVersion < OPENCLAW_AGENT_SCHEMA_VERSION) {
    throw new SqliteSchemaMismatchError(
      `OpenClaw agent database ${options.pathname} uses schema version ${userVersion}; run openclaw doctor --fix before compacting it.`,
    );
  }
  if (metadata.schemaVersion !== userVersion) {
    throw new SqliteSchemaMismatchError(
      `OpenClaw agent database ${options.pathname} metadata schema version ${metadata.schemaVersion ?? "invalid"} does not match ${userVersion}; run openclaw doctor --fix before compacting it.`,
    );
  }
  return assertOpenClawAgentSchemaContains(
    database,
    options.pathname,
    OPENCLAW_AGENT_SCHEMA_SQL,
    "current",
    options.allowStartupIndexRepair,
  );
}

export async function migrateOpenClawAgentDatabaseForMaintenance(
  options: {
    agentId: string;
    pathname: string;
    env?: NodeJS.ProcessEnv;
    register?: boolean;
    integrityCheck?: "quick" | "full";
    rebuildAllIndexes?: boolean;
  },
  maintenance: OpenClawStateLeaseContext,
): Promise<boolean> {
  const agentId = normalizeAgentId(options.agentId);
  const pathname = options.pathname;
  const env = { ...(options.env ?? process.env) };
  const cleanup = getAgentDeletionDatabaseCleanup({ agentId, path: pathname, env });
  const assertOwned = () => {
    maintenance.signal.throwIfAborted();
    assertAgentDatabaseMaintenanceAuthority(maintenance);
    cleanup?.assertCurrent();
  };
  assertOwned();
  invalidateOpenClawAgentDatabaseIntegrityBeforeMutation(pathname);
  const database = openNodeSqliteDatabase(pathname);
  try {
    invalidateSqliteSchemaFacts(database);
    configureSqliteMaintenanceCache(database);
    enableNodeSqliteKyselyStatementCache(database);
    database.exec(`PRAGMA busy_timeout = ${OPENCLAW_SQLITE_BUSY_TIMEOUT_MS};`);
    const metadata = readExistingAgentSchemaMeta(database);
    if (!metadata) {
      if (options.register) {
        assertOpenClawAgentDatabaseForMaintenance(database, { agentId, pathname });
      }
      return false;
    }
    assertExistingAgentSchemaOwner(metadata, agentId, pathname);
    const userVersion = assertSupportedAgentSchemaVersion(database, pathname);
    const metadataVersion = metadata.schemaVersion;
    const hasCurrentVersion =
      userVersion >= OPENCLAW_AGENT_SCHEMA_VERSION && metadataVersion === userVersion;
    const hasSupportedOlderVersion =
      userVersion >= 1 &&
      userVersion < OPENCLAW_AGENT_SCHEMA_VERSION &&
      metadataVersion === userVersion;
    if (!hasCurrentVersion && !hasSupportedOlderVersion) {
      if (options.register) {
        assertOpenClawAgentDatabaseForMaintenance(database, { agentId, pathname });
      }
      return false;
    }
    const repairIndexes = async () => {
      const changes = await repairDoctorSqliteIndexCorruptionAsync(database, pathname, {
        ftsSchemas: AGENT_FTS_SCHEMAS,
        rebuildAllIndexes: options.rebuildAllIndexes,
        label: `agent ${agentId}`,
        describeRepair: options.rebuildAllIndexes
          ? (indexes) =>
              `Warning: Rebuilt ${indexes.length} agent ${agentId} SQLite indexes after page damage.`
          : options.rebuildAllIndexes === false
            ? (indexes) =>
                `Warning: Rebuilt corrupt agent ${agentId} SQLite indexes: ${indexes.join(", ")}.`
            : undefined,
        assertCurrent: () => {
          assertOwned();
          assertOpenClawAgentDatabaseOwner(database, { agentId, pathname });
          assertSupportedAgentSchemaVersion(database, pathname);
        },
      });
      for (const change of changes) {
        agentDbLog.warn(change);
      }
      return changes.length > 0;
    };
    if (userVersion === AGENT_MEDIA_SCHEMA_VERSION) {
      await repairIndexes();
    }
    const operation = ensureOpenClawAgentDatabaseSchemaSteps(database, {
      agentId,
      path: pathname,
      env,
      register: options.register,
      integrityCheck:
        options.integrityCheck ?? getOpenClawDatabaseMaintenanceScope()?.sqliteIntegrityCheck,
    });
    await runSqliteIntegrityOperationInWorker(operation, {
      busyTimeoutMs: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
      signal: maintenance.signal,
      beforeResume: () => {
        assertOwned();
        invalidateSqliteSchemaFacts(database);
        assertExistingAgentSchemaOwner(readExistingAgentSchemaMeta(database), agentId, pathname);
        assertSupportedAgentSchemaVersion(database, pathname);
      },
      repairIntegrityError: repairIndexes,
    });
    assertOwned();
    assertOpenClawAgentDatabaseForMaintenance(database, {
      agentId,
      pathname,
    });
    return true;
  } finally {
    clearNodeSqliteKyselyCacheForDatabase(database);
    database.close();
  }
}

export async function preparePendingAgentDeletionDatabasesForMaintenance(
  options: { targets: readonly { agentId: string; path: string }[]; env: NodeJS.ProcessEnv },
  maintenance: OpenClawStateLeaseContext,
): Promise<string[]> {
  const [{ withAgentDeletion }, { listPendingAgentDeletionJournalsAsync }] = await Promise.all([
    import("../agents/agent-lifecycle-registry.js"),
    import("./agent-deletion-journal.js"),
  ]);
  const { env } = options;
  const pending = await listPendingAgentDeletionJournalsAsync({ env });
  const pendingByAgent = new Map<string, string[]>();
  for (const target of options.targets) {
    const paths = pendingByAgent.get(target.agentId) ?? [];
    paths.push(target.path);
    pendingByAgent.set(target.agentId, paths);
  }
  const changes: string[] = [];
  for (const [agentId, paths] of pendingByAgent) {
    maintenance.assertOwned();
    const journal = pending.entries.find((entry) => entry.agentId === agentId);
    if (!journal) {
      throw new Error(`Agent ${agentId} deletion changed before schema preparation.`);
    }
    await withAgentDeletion(
      agentId,
      async (begin) => {
        const deletion = await begin(journal, { recoveryOperationId: journal.operationId });
        for (const pathname of paths) {
          await deletion.runDatabaseCleanup({ agentId, path: pathname }, () =>
            migrateOpenClawAgentDatabaseForMaintenance(
              { agentId, pathname, env, register: true },
              maintenance,
            ),
          );
          changes.push(
            `Prepared agent database schema in ${pathname} for pending deletion recovery.`,
          );
        }
      },
      { env },
    );
  }
  return changes;
}
