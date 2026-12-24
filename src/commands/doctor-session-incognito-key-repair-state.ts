import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../infra/kysely-sync.js";
import type { EngineConnection } from "../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";
import { mapNestedStrings } from "../shared/map-nested-strings.js";
import { readTableColumns } from "../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateKyselyDatabase } from "../state/openclaw-state-db.generated.js";

export type ReservedKeyRename = { from: string; to: string };

const REPAIR_JOURNAL_SCOPE = "doctor-session-key-migration";
const REPAIR_JOURNAL_KEY = "reserved-incognito-v1";

type SharedStateSessionKeyColumn = {
  column: string;
  json: boolean;
  storePathColumn?: string;
  table: string;
};

type SharedStateSchemaDatabase = {
  sqlite_schema: { name: string; type: string };
};

type DynamicSharedStateDatabase = Record<string, Record<string, unknown>>;

function listTuiLastSessionStateRows(database: EngineConnection) {
  const db =
    getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "config_machine_state">>(database);
  return executeSqliteQuerySync(
    database,
    db
      .selectFrom("config_machine_state")
      .select(["state_key", "value_json"])
      .where("state_key", "like", "tui.lastSession.%"),
  ).rows;
}

function schemaIdentifier(value: string) {
  return sql.id(value); // kysely-allow-raw -- value comes only from admitted schema metadata.
}

function listSharedStateSessionKeyColumns(
  database: EngineConnection,
): SharedStateSessionKeyColumn[] {
  const db = getNodeSqliteKysely<SharedStateSchemaDatabase>(database);
  const tables = isPostgresSqlConnection(database)
    ? (getPostgresPhysicalFacts(database)
        ?.catalog.filter((fact) => fact.kind === "table")
        .map((fact) => ({ name: fact.table })) ?? [])
    : executeSqliteQuerySync(
        database,
        db
          .selectFrom("sqlite_schema")
          .select("name")
          .where("type", "=", "table")
          .where("name", "not like", "sqlite_%"),
      ).rows;
  return tables.flatMap(({ name: table }) => {
    const columns = isPostgresSqlConnection(database)
      ? [...readTableColumns(database, table)].map((name) => ({ name }))
      : (executeSqliteQuerySync(
          database,
          db
            .selectFrom(sql`pragma_table_info(${table})`.as("pragma_columns"))
            .select(sql`name`.as("name")),
        ).rows as Array<{ name: string }>);
    return columns.flatMap(({ name: column }): SharedStateSessionKeyColumn[] => {
      if (column === "session_key" || column.endsWith("_session_key")) {
        const storePathColumn = column.replace(/session_key$/u, "store_path");
        return [
          {
            table,
            column,
            json: false,
            ...(columns.some(({ name }) => name === storePathColumn) ? { storePathColumn } : {}),
          },
        ];
      }
      return column.endsWith("_session_keys_json") ? [{ table, column, json: true }] : [];
    });
  });
}

function collectSharedStateSessionKeys(
  database: EngineConnection,
  isCurrentStore: (storePath: string) => boolean,
) {
  const db = getNodeSqliteKysely<DynamicSharedStateDatabase>(database);
  const keys = new Set<string>();
  const keysByOtherStore = new Map<string, Set<string>>();
  for (const { table, column, json, storePathColumn } of listSharedStateSessionKeyColumns(
    database,
  )) {
    const columnId = schemaIdentifier(column);
    const rows = executeSqliteQuerySync(
      database,
      db
        .selectFrom(sql`${schemaIdentifier(table)}`.as("session_key_table"))
        .select(columnId.as("value"))
        .$if(storePathColumn !== undefined, (query) =>
          query.select(schemaIdentifier(storePathColumn!).as("storePath")),
        )
        .where(columnId, "is not", null),
    ).rows as Array<{ value: unknown; storePath?: unknown }>;
    for (const { value, storePath } of rows) {
      if (!json && typeof value === "string") {
        if (typeof storePath !== "string" || isCurrentStore(storePath)) {
          keys.add(value);
          continue;
        }
        const storeKeys = keysByOtherStore.get(storePath) ?? new Set();
        keysByOtherStore.set(storePath, storeKeys.add(value));
      } else if (json && typeof value === "string") {
        try {
          collectJsonStringValues(JSON.parse(value), keys);
        } catch {}
      }
    }
  }
  for (const row of listTuiLastSessionStateRows(database)) {
    const sessionKey: unknown = JSON.parse(row.value_json);
    if (typeof sessionKey === "string") {
      keys.add(sessionKey);
    }
  }
  return { keys, keysByOtherStore };
}

export function rewriteSharedStateSessionKeys(
  database: EngineConnection,
  renames: ReadonlyMap<string, string>,
  isRenamedInStore: (sessionKey: string, storePath: string) => boolean,
): void {
  const db = getNodeSqliteKysely<DynamicSharedStateDatabase>(database);
  for (const { table, column, json, storePathColumn } of listSharedStateSessionKeyColumns(
    database,
  )) {
    const tableId = schemaIdentifier(table);
    const columnId = schemaIdentifier(column);
    if (!json) {
      for (const [from, to] of renames) {
        const update = db
          .updateTable(sql`${tableId}`.as("session_key_table"))
          .set(columnId, to)
          .where(columnId, "=", from);
        if (!storePathColumn) {
          executeSqliteQuerySync(database, update);
          continue;
        }
        const storePathId = schemaIdentifier(storePathColumn);
        const stores = executeSqliteQuerySync(
          database,
          db
            .selectFrom(sql`${tableId}`.as("session_key_table"))
            .select(storePathId.as("storePath"))
            .distinct()
            .where(columnId, "=", from),
        ).rows as Array<{ storePath: string | null }>;
        for (const { storePath } of stores) {
          if (storePath === null) {
            executeSqliteQuerySync(database, update.where(storePathId, "is", null));
          } else if (isRenamedInStore(from, storePath)) {
            executeSqliteQuerySync(database, update.where(storePathId, "=", storePath));
          }
        }
      }
      continue;
    }
    const rows = executeSqliteQuerySync(
      database,
      db.selectFrom(sql`${tableId}`.as("session_key_table")).select(columnId.as("value")),
    ).rows as Array<{ value: unknown }>;
    for (const row of rows) {
      if (typeof row.value !== "string") {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      const rewritten = JSON.stringify(
        mapNestedStrings(parsed, (value) => renames.get(value) ?? value),
      );
      if (rewritten !== row.value) {
        executeSqliteQuerySync(
          database,
          db
            .updateTable(sql`${tableId}`.as("session_key_table"))
            .set(columnId, rewritten)
            .where(columnId, "=", row.value),
        );
      }
    }
  }
  const stateDb =
    getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "config_machine_state">>(database);
  for (const row of listTuiLastSessionStateRows(database)) {
    const sessionKey: unknown = JSON.parse(row.value_json);
    const renamedKey = typeof sessionKey === "string" ? renames.get(sessionKey) : undefined;
    if (renamedKey) {
      executeSqliteQuerySync(
        database,
        stateDb
          .updateTable("config_machine_state")
          .set({ value_json: JSON.stringify(renamedKey) })
          .where("state_key", "=", row.state_key),
      );
    }
  }
}

function collectJsonStringValues(value: unknown, values: Set<string>): void {
  if (typeof value === "string") {
    values.add(value);
    return;
  }
  if (!value || typeof value !== "object") {
    return;
  }
  for (const item of Array.isArray(value) ? value : Object.values(value)) {
    collectJsonStringValues(item, values);
  }
}

function readRepairJournal(database: EngineConnection): ReservedKeyRename[] {
  const db = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "state_leases">>(database);
  const row = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom("state_leases")
      .select("payload_json")
      .where("scope", "=", REPAIR_JOURNAL_SCOPE)
      .where("lease_key", "=", REPAIR_JOURNAL_KEY),
  );
  if (!row?.payload_json) {
    return [];
  }
  const parsed = JSON.parse(row.payload_json) as { renames?: unknown; version?: unknown };
  if (parsed.version !== 1 || !Array.isArray(parsed.renames)) {
    throw new Error("Invalid reserved incognito session key repair journal");
  }
  return parsed.renames.map((item) => {
    if (!isRecord(item) || typeof item.from !== "string" || typeof item.to !== "string") {
      throw new Error("Invalid reserved incognito session key repair journal entry");
    }
    return { from: item.from, to: item.to };
  });
}

export function readReservedIncognitoKeyRepairState(
  database: EngineConnection,
  isCurrentStore: (storePath: string) => boolean,
) {
  const { keys, keysByOtherStore } = collectSharedStateSessionKeys(database, isCurrentStore);
  const otherStores = [...keysByOtherStore];
  return {
    occupiedKeys: new Set([...keys, ...otherStores.flatMap(([, storeKeys]) => [...storeKeys])]),
    reservedKeys: [...keys].filter(isIncognitoSessionKey),
    otherStoresWithReservedKeys: otherStores.flatMap(([storePath, storeKeys]) =>
      [...storeKeys].some(isIncognitoSessionKey) ? [storePath] : [],
    ),
    renames: readRepairJournal(database),
  };
}

export function writeRepairJournal(
  database: EngineConnection,
  renames: readonly ReservedKeyRename[],
): void {
  const now = Date.now();
  const db = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "state_leases">>(database);
  executeSqliteQuerySync(
    database,
    db
      .insertInto("state_leases")
      .values({
        scope: REPAIR_JOURNAL_SCOPE,
        lease_key: REPAIR_JOURNAL_KEY,
        owner: "openclaw-doctor",
        expires_at: null,
        heartbeat_at: null,
        payload_json: JSON.stringify({ version: 1, renames }),
        created_at: now,
        updated_at: now,
      })
      .onConflict((conflict) =>
        conflict.columns(["scope", "lease_key"]).doUpdateSet({
          owner: "openclaw-doctor",
          payload_json: JSON.stringify({ version: 1, renames }),
          updated_at: now,
        }),
      ),
  );
}

export function deleteRepairJournal(database: EngineConnection): void {
  const db = getNodeSqliteKysely<Pick<OpenClawStateKyselyDatabase, "state_leases">>(database);
  executeSqliteQuerySync(
    database,
    db
      .deleteFrom("state_leases")
      .where("scope", "=", REPAIR_JOURNAL_SCOPE)
      .where("lease_key", "=", REPAIR_JOURNAL_KEY),
  );
}
