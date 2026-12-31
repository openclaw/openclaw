import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { openNodeSqliteDatabase, resolveExistingSqliteFileUri } from "../infra/node-sqlite.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { setSqliteBusyTimeout } from "../infra/sqlite-busy-timeout.js";
import { getOrLoadSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import {
  classifyGatewayStorageFailure,
  readSqliteInspectionOperation,
} from "../infra/sqlite-error-diagnostics.js";
import { SqliteSnapshotCleanupError } from "../infra/sqlite-lifecycle-errors.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { SqliteReadOnlyInspectionContentionError } from "../infra/sqlite-readonly-worker-protocol.js";
import {
  invalidateSqliteSchemaFacts,
  runSqliteReadOperationSync,
} from "../infra/sqlite-schema-facts.js";
import {
  hasSqliteSnapshotCapacityCode,
  isSqliteSnapshotCapacityError,
} from "../infra/sqlite-snapshot-capacity-error.js";
import { openSqliteReadOnlyDatabase } from "../infra/sqlite-snapshot-source.js";
import { sqliteSnapshotStagingError } from "../infra/sqlite-snapshot-staging.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { artifactPreservingReads } from "./artifact-preserving-state-reads.js";
import { agentDatabaseBorrowers as cache } from "./openclaw-agent-db-borrower.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  type OpenClawAgentDatabaseOwnerInspection,
} from "./openclaw-agent-db-contract.js";
import { agentEngineInput, openAgentEngineStore } from "./openclaw-agent-db-engine.js";
import { agentSchemaMetadataKey } from "./openclaw-agent-db-metadata.js";
import {
  assertSupportedAgentSchemaVersion,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-schema-read.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "./openclaw-state-db-contract.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";

export async function inspectFreshAgentDatabaseOwner(
  pathname: string,
): Promise<OpenClawAgentDatabaseOwnerInspection> {
  if (!agentEngineInput()) {
    return inspectOpenClawAgentDatabaseOwner(pathname, { revalidateSchema: true });
  }
  const { createAgentSchemaInspectionWorker } =
    await import("./openclaw-agent-schema-inspection-worker.js");
  await using reader = createAgentSchemaInspectionWorker();
  try {
    const inspection = await reader.inspect({
      pathname,
      supportedVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      inspectOwnership: true,
    });
    const meta = inspection?.agentSchemaMeta;
    if (
      !inspection ||
      inspection.failure ||
      inspection.reason !== undefined ||
      inspection.version < OPENCLAW_AGENT_SCHEMA_VERSION ||
      (inspection.minReader ?? inspection.version) > OPENCLAW_AGENT_SCHEMA_VERSION ||
      meta?.role !== "agent" ||
      !meta.agentId ||
      meta.schemaVersion !== inspection.version
    ) {
      return { status: "unreadable" };
    }
    return { status: "owned", agentId: normalizeAgentId(meta.agentId) };
  } catch {
    resolveSqliteInspectionSignal()?.throwIfAborted();
    return { status: "unreadable" };
  }
}

export function inspectOpenClawAgentDatabaseOwner(
  pathname: string,
  options?: { revalidateSchema: true },
): OpenClawAgentDatabaseOwnerInspection {
  if (isMainThread && agentEngineInput()) {
    const metadata = getOrLoadSqliteDatabaseAdmissionForPath(
      pathname,
      agentSchemaMetadataKey,
      () => undefined,
    );
    if (!options?.revalidateSchema && metadata?.role === "agent" && metadata.agentId) {
      return { status: "owned", agentId: normalizeAgentId(metadata.agentId) };
    }
    throw new Error(
      "PostgreSQL agent ownership requires worker preparation before synchronous inspection; use the asynchronous agent database preparation owner.",
    );
  }
  let db: DatabaseSync | undefined;
  let engine: EngineConnection | undefined;
  try {
    const resolvedPath = path.resolve(pathname);
    const opened = cache.databases.get(resolvedPath);
    if (!options?.revalidateSchema && opened?.db.isOpen && !cache.failures.has(resolvedPath)) {
      runSqliteReadOperationSync(opened.db, () =>
        assertSupportedAgentSchemaVersion(opened.db, pathname),
      );
      cache.idleTimers.get(opened.db)?.refresh();
      return { status: "owned", agentId: opened.agentId };
    }
    db = agentEngineInput()
      ? openNodeSqliteDatabase(resolveExistingSqliteFileUri(pathname), {
          timeout: OPENCLAW_SQLITE_BUSY_TIMEOUT_MS,
        })
      : openSqliteReadOnlyDatabase(pathname, { readOnly: true });
    setSqliteBusyTimeout(db, OPENCLAW_SQLITE_BUSY_TIMEOUT_MS);
    if (agentEngineInput()) {
      engine = openAgentEngineStore(db, undefined, pathname, true);
    } else if (options?.revalidateSchema) {
      invalidateSqliteSchemaFacts(db);
      if (tableExists(db, "openclaw_engine_anchor")) {
        return { status: "unreadable" };
      }
    }
    assertSupportedAgentSchemaVersion(engine ?? db, pathname);
    const existing = readExistingAgentSchemaMeta(engine ?? db);
    if (!existing) {
      return { status: "unowned" };
    }
    if (existing.role !== "agent" || !existing.agentId) {
      return { status: "unreadable" };
    }
    return { status: "owned", agentId: normalizeAgentId(existing.agentId) };
  } catch (error) {
    const scope = artifactPreservingReads.getStore();
    if (scope && scope.temporary) {
      const directory = db && scope.snapshotReaders?.get(db);
      const failure = directory ? classifyGatewayStorageFailure(error) : undefined;
      if (
        directory &&
        (failure === "SQLITE_IOERR" ||
          failure === "SQLITE_FULL" ||
          failure === "SQLITE_READONLY" ||
          (error instanceof Error && hasSqliteSnapshotCapacityCode(error)))
      ) {
        throw sqliteSnapshotStagingError(directory, error);
      }
      if (
        readSqliteInspectionOperation(error) === "snapshot" ||
        isSqliteSnapshotCapacityError(error) ||
        error instanceof SqliteReadOnlyInspectionContentionError ||
        error instanceof SqliteSnapshotCleanupError
      ) {
        throw error;
      }
    }
    return { status: "unreadable" };
  } finally {
    try {
      engine?.close();
    } finally {
      db?.close();
    }
  }
}
