import { lstatSync, statSync } from "node:fs";
import path from "node:path";
import { requireNativeDatabaseFile } from "../infra/database-engine/physical-facts.js";
import { hasErrnoCode } from "../infra/errno.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import {
  getAdmittedSqliteSchemaFacts,
  type SqliteSchemaFacts,
} from "../infra/sqlite-schema-facts.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { OpenClawRegisteredAgentDatabase } from "./openclaw-agent-db-contract.js";
import {
  hasAuthProbeDatabasePathCandidate,
  isAuthProbeOwnedAgentDatabasePath,
  isMissingAuthProbeRegistryPath,
} from "./openclaw-agent-db.paths.js";
import { getStateRuntimeSchemaAdmission } from "./openclaw-state-db-admission.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import {
  assertCanonicalAgentDatabasesPrimaryKey,
  detectOpenClawStateDatabaseSchemaMigrationsFromDatabase,
  STATE_SCHEMA_MIGRATION_READ_TABLES,
} from "./openclaw-state-db-schema-repair.js";
import type { DB as OpenClawStateKyselyDatabase } from "./openclaw-state-db.generated.js";
import { resolveOpenClawRegisteredAgentDatabasePath } from "./openclaw-state-db.paths.js";

type OpenClawAgentRegistryDatabase = Pick<OpenClawStateKyselyDatabase, "agent_databases"> & {
  sqlite_master: { name: string; type: string };
};

const readableSchemas = new WeakSet<SqliteSchemaFacts>();

export function hasUnavailableMissingSqlitePath(pathname: string): boolean {
  for (const candidate of resolveSqliteDatabaseFilePaths(pathname)) {
    try {
      lstatSync(candidate);
      return true;
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        return true;
      }
    }
  }

  let ancestor = path.dirname(pathname);
  while (true) {
    try {
      const stat = lstatSync(ancestor);
      if (!stat.isSymbolicLink()) {
        return !stat.isDirectory();
      }
      try {
        return !statSync(ancestor).isDirectory();
      } catch {
        return true;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT")) {
        return true;
      }
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) {
      return false;
    }
    ancestor = parent;
  }
}

export function readOpenClawAgentDatabaseRegistryRows(
  database: EngineConnection,
  pathname: string,
) {
  const db = getNodeSqliteKysely<OpenClawAgentRegistryDatabase>(database);
  const schema = getAdmittedSqliteSchemaFacts(database);
  const registryTable = isPostgresSqlConnection(database)
    ? tableExists(database, "agent_databases")
      ? { type: "table" }
      : undefined
    : schema
      ? schema.tables.has("agent_databases")
        ? { type: "table" }
        : schema.views.has("agent_databases") ||
            schema.indexes.has("agent_databases") ||
            schema.triggers.has("agent_databases")
          ? { type: "invalid" }
          : undefined
      : executeSqliteQueryTakeFirstSync(
          database,
          db.selectFrom("sqlite_master").select("type").where("name", "=", "agent_databases"),
        );
  if (!registryTable) {
    return [];
  }
  if (registryTable.type !== "table") {
    throw new Error(`OpenClaw state database ${pathname} has an invalid agent registry.`);
  }
  return executeSqliteQuerySync(
    database,
    db.selectFrom("agent_databases").selectAll().orderBy("agent_id", "asc").orderBy("path", "asc"),
  ).rows;
}

export function readAgentDatabasePreflightTargets(
  database: EngineConnection,
  registryPath: string,
) {
  return readOpenClawAgentDatabaseRegistryRows(database, registryPath).flatMap((row) =>
    typeof row.agent_id === "string" && typeof row.path === "string"
      ? [
          {
            agentId: row.agent_id,
            path: resolveOpenClawRegisteredAgentDatabasePath(registryPath, row.path),
          },
        ]
      : [],
  );
}

export function readRegisteredAgentDatabaseRows(
  database: EngineConnection,
  pathname: string,
  artifactPreserving: boolean,
  options?: { authProbeTempRoot?: string },
): OpenClawRegisteredAgentDatabase[] {
  if (isPostgresSqlConnection(database)) {
    if (artifactPreserving) {
      requireNativeDatabaseFile("postgres", "file-snapshot");
    }
  } else if (!getStateRuntimeSchemaAdmission(database)) {
    if (artifactPreserving) {
      assertCanonicalAgentDatabasesPrimaryKey(database, pathname);
    } else {
      const schema = getAdmittedSqliteSchemaFacts(database);
      if (!schema || !readableSchemas.has(schema)) {
        if (
          detectOpenClawStateDatabaseSchemaMigrationsFromDatabase(database, pathname).some(
            ({ kind }) => STATE_SCHEMA_MIGRATION_READ_TABLES[kind].includes("agent_databases"),
          )
        ) {
          throw new Error(
            `OpenClaw state database ${pathname} has a legacy agent database registry schema; run openclaw doctor --fix to migrate it.`,
          );
        }
        if (schema) {
          readableSchemas.add(schema);
        }
      }
    }
  }
  const rows = readOpenClawAgentDatabaseRegistryRows(database, pathname).map((row) => ({
    agentId: normalizeAgentId(row.agent_id),
    path: resolveOpenClawRegisteredAgentDatabasePath(pathname, row.path),
    schemaVersion: row.schema_version,
    lastSeenAt: row.last_seen_at,
    sizeBytes: row.size_bytes,
  }));
  return options?.authProbeTempRoot !== undefined
    ? filterDiscoveryRegisteredAgentDatabases(rows, options.authProbeTempRoot)
    : rows;
}

export function filterDiscoveryRegisteredAgentDatabases(
  rows: readonly OpenClawRegisteredAgentDatabase[],
  activeTempRoot: string,
): OpenClawRegisteredAgentDatabase[] {
  return rows.filter((entry) => {
    if (!hasAuthProbeDatabasePathCandidate(entry.path)) {
      return true;
    }
    if (isAuthProbeOwnedAgentDatabasePath(entry.path)) {
      return false;
    }
    if (!isMissingAuthProbeRegistryPath(entry.path, activeTempRoot)) {
      return true;
    }
    return hasUnavailableMissingSqlitePath(entry.path);
  });
}
