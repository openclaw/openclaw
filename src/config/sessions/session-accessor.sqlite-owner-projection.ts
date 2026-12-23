import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sql } from "kysely";
import {
  createSqliteQueryCache,
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import { parseSqliteTableDefinition } from "../../infra/sqlite-schema-contract-assembly.js";
import {
  getAdmittedSqliteSchemaFacts,
  runSqliteReadOperationSync,
  type SqliteSchemaFacts,
} from "../../infra/sqlite-schema-facts.js";
import { SESSION_OWNER_COLUMN_DEFINITIONS } from "../../state/openclaw-agent-db-additive-columns.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { readTableColumns } from "../../state/openclaw-state-db-schema-helpers.js";
import type { SessionActor } from "./session-entry-provenance.js";
import type { SqliteSessionOwnerRow } from "./session-entry-storage.types.js";
import type { SessionEntry } from "./types.js";

export type { SqliteSessionOwnerRow } from "./session-entry-storage.types.js";

type SessionOwnerColumnSupport = "none" | "partial" | "complete";

const ownerColumnAvailability = new WeakMap<SqliteSchemaFacts, SessionOwnerColumnSupport>();
const rawOwnerColumnRead = createSqliteQueryCache((database) =>
  prepareSqliteQuerySync(database, () =>
    getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database)
      .selectFrom(sql`pragma_table_info('session_nodes')`.as("pragma_columns"))
      .select(sql`name`.as("name")),
  ),
);

function actorFromColumns(type: unknown, id: unknown): SessionActor | undefined {
  const normalizedType = type === "human" || type === "agent" || type === "system" ? type : null;
  const normalizedId = normalizeOptionalString(id);
  return normalizedType && normalizedId ? { type: normalizedType, id: normalizedId } : undefined;
}

/** Only empty owner columns prove absence: the projection also drops a partial or unknown owner. */
export function isSqliteSessionOwnerProvenAbsent(
  database: EngineConnection,
  sessionKey: string,
): boolean {
  const support = readSessionOwnerColumnSupport(database);
  if (support !== "complete") {
    // A store without any owner column can't hold an owner; an incomplete group can hide one.
    return support === "none";
  }
  const row = executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<OpenClawAgentKyselyDatabase>(database)
      .selectFrom("session_nodes")
      .select(["owner_actor_type", "owner_actor_id"])
      .where("session_key", "=", sessionKey)
      .limit(1),
  ).rows[0];
  return row !== undefined && row.owner_actor_type === null && row.owner_actor_id === null;
}

export function readSqliteSessionOwner(row: SqliteSessionOwnerRow): SessionEntry["owner"] {
  const actor = actorFromColumns(row.owner_actor_type, row.owner_actor_id);
  if (!actor) {
    return undefined;
  }
  const assignedBy = actorFromColumns(row.owner_assigned_by_type, row.owner_assigned_by_id);
  const assignedAt =
    typeof row.owner_assigned_at === "number" && Number.isFinite(row.owner_assigned_at)
      ? row.owner_assigned_at
      : undefined;
  return {
    actor,
    ...(assignedBy ? { assignedBy } : {}),
    ...(assignedAt !== undefined ? { assignedAt } : {}),
  };
}

export function projectSqliteSessionOwner(
  entry: SessionEntry,
  row: SqliteSessionOwnerRow,
): SessionEntry {
  const owner = readSqliteSessionOwner(row);
  return owner ? { ...entry, owner } : entry;
}

function classifySessionOwnerColumns(
  columns: { has(columnName: string): boolean } | undefined,
): SessionOwnerColumnSupport {
  const present = SESSION_OWNER_COLUMN_DEFINITIONS.filter(({ columnName }) =>
    columns?.has(columnName),
  ).length;
  if (present === 0) {
    return "none";
  }
  return present === SESSION_OWNER_COLUMN_DEFINITIONS.length ? "complete" : "partial";
}

function readSessionOwnerColumnSupport(database: EngineConnection): SessionOwnerColumnSupport {
  if (isPostgresSqlConnection(database)) {
    return classifySessionOwnerColumns(readTableColumns(database, "session_nodes"));
  }
  return runSqliteReadOperationSync(database, () => {
    const schema = getAdmittedSqliteSchemaFacts(database);
    if (schema) {
      let support = ownerColumnAvailability.get(schema);
      if (support === undefined) {
        const definition = schema.tableSql.get("session_nodes");
        support = classifySessionOwnerColumns(
          definition === undefined
            ? undefined
            : parseSqliteTableDefinition(definition, "session_nodes").columns,
        );
        ownerColumnAvailability.set(schema, support);
      }
      return support;
    }
    const tableInfoRows = rawOwnerColumnRead(database)(undefined).rows;
    return classifySessionOwnerColumns(
      new Set(tableInfoRows.flatMap((row) => (typeof row.name === "string" ? [row.name] : []))),
    );
  });
}

export function hasSqliteSessionOwnerColumns(database: EngineConnection): boolean {
  return readSessionOwnerColumnSupport(database) === "complete";
}
