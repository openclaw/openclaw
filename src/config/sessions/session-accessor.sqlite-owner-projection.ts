import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { sql } from "kysely";
import {
  createSqliteQueryCache,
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

export const sessionOwnerColumns = SESSION_OWNER_COLUMN_DEFINITIONS.map(
  ({ columnName }) => `session_nodes.${columnName}` as const,
);
const ownerColumnAvailability = new WeakMap<SqliteSchemaFacts, boolean>();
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

export function assignmentSourcePrefix(
  entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision">,
  actor: SessionActor,
) {
  return (
    JSON.stringify([entry.sessionId, entry.lifecycleRevision ?? null, actor.type, actor.id]) + ":"
  );
}

export function readSqliteSessionOwnerFields(row: SqliteSessionOwnerRow, entry?: SessionEntry) {
  const actor = actorFromColumns(row.owner_actor_type, row.owner_actor_id);
  const assignedBy = actorFromColumns(row.owner_assigned_by_type, row.owner_assigned_by_id);
  const creator = entry?.createdActor;
  const legacySourceProfileId =
    row.authority_source === null
      ? actor
        ? actor.type === "human"
          ? actor.id
          : undefined
        : creator?.type === "human" && creator.source === "profile"
          ? creator.id
          : undefined
      : undefined;
  const prefix = actor && entry && assignmentSourcePrefix(entry, actor);
  const sourceProfileId =
    prefix && row.authority_source?.startsWith(prefix)
      ? normalizeOptionalString(row.authority_source.slice(prefix.length))
      : undefined;
  const assignedAt =
    typeof row.owner_assigned_at === "number" && Number.isFinite(row.owner_assigned_at)
      ? row.owner_assigned_at
      : undefined;
  return {
    ...(actor
      ? {
          owner: {
            actor,
            ...(assignedBy ? { assignedBy } : {}),
            ...(sourceProfileId ? { sourceProfileId } : {}),
            ...(assignedAt !== undefined ? { assignedAt } : {}),
          },
        }
      : {}),
    ...(legacySourceProfileId ? { legacySourceProfileId } : {}),
  };
}

export function projectSqliteSessionOwner(
  entry: SessionEntry,
  row: SqliteSessionOwnerRow,
): SessionEntry {
  return { ...entry, ...readSqliteSessionOwnerFields(row, entry) };
}

export function hasSqliteSessionOwnerColumns(database: EngineConnection): boolean {
  if (isPostgresSqlConnection(database)) {
    const columns = readTableColumns(database, "session_nodes");
    return SESSION_OWNER_COLUMN_DEFINITIONS.every(({ columnName }) => columns.has(columnName));
  }
  return runSqliteReadOperationSync(database, () => {
    const schema = getAdmittedSqliteSchemaFacts(database);
    if (schema) {
      let available = ownerColumnAvailability.get(schema);
      if (available === undefined) {
        const definition = schema.tableSql.get("session_nodes");
        const columns =
          definition === undefined
            ? undefined
            : parseSqliteTableDefinition(definition, "session_nodes").columns;
        available = SESSION_OWNER_COLUMN_DEFINITIONS.every(({ columnName }) =>
          columns?.has(columnName),
        );
        ownerColumnAvailability.set(schema, available);
      }
      return available;
    }
    // Raw maintenance handles and dynamic authorizers cannot lend retained schema facts.
    const tableInfoRows = rawOwnerColumnRead(database)(undefined).rows;
    const columns = new Set(
      tableInfoRows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
    );
    return SESSION_OWNER_COLUMN_DEFINITIONS.every(({ columnName }) => columns.has(columnName));
  });
}
