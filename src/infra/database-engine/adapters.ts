import type { DatabaseSync } from "node:sqlite";
import { redactSensitiveText } from "../../logging/redact.js";
import { getNodeSqliteKysely } from "../kysely-sync.js";
import { PostgresSyncConnection } from "../postgres-sync/connection.js";
import { isPostgresSqlConnection, type PostgresSqlConnection } from "../sql-connection.js";
import {
  runSqliteDeferredTransactionSync,
  runSqliteReadSnapshotSync,
} from "../sqlite-transaction.js";
import { postgresWriterAdmission } from "./context.js";
import type { DatabaseEngineAdapter } from "./contract.js";
import { observeConnection } from "./observation.js";
import { POSTGRES_LOCK_TIMEOUT_MS, POSTGRES_STATEMENT_TIMEOUT_MS } from "./policy.js";
import {
  postgresSchemaSql,
  verifyAndRecordPostgresSchema,
  readPostgresSchema,
  verifyPostgresSchema,
  withPostgresSearchExtensions,
} from "./postgres-schema.js";
import { admitPostgresSearch } from "./postgres-search-schema.js";
import type { DatabaseEngineInput } from "./types.js";
import { isPostgresWriterOperation } from "./writer-operation.js";

export { admitStoreSearch } from "./search-admission.js";

export const databaseEngineAdapters: {
  readonly sqlite: Pick<DatabaseEngineAdapter<DatabaseSync>, "openConnection"> & {
    schema: Pick<DatabaseEngineAdapter<DatabaseSync>["schema"], "bootstrap">;
  };
  readonly postgres: Pick<
    DatabaseEngineAdapter<PostgresSyncConnection>,
    "openConnection" | "schema"
  >;
} = {
  sqlite: {
    openConnection: ({ anchor }) => observeConnection(anchor),
    schema: {
      bootstrap: (store) => store.openSqlite(),
    },
  },
  postgres: {
    openConnection: (store) => {
      if (!store.input || !store.storeId || !store.namespace) {
        throw new Error("PostgreSQL store is not admitted");
      }
      if (store.input.readOnly && store.input.reader && !isPostgresWriterOperation()) {
        return PostgresSyncConnection.openReader(
          store.input.reader,
          store.namespace,
          store.anchor,
          store.storeId,
          store.input.connection,
          store.reusePostgresConnection,
        );
      }
      try {
        return new PostgresSyncConnection(
          store.input.connection,
          store.namespace,
          store.anchor,
          store.storeId,
          {
            reuse: store.reusePostgresConnection,
            readOnly: store.input.readOnly,
            ...postgresWriterAdmission(store.input),
            lockTimeoutMs: POSTGRES_LOCK_TIMEOUT_MS,
            statementTimeoutMs: POSTGRES_STATEMENT_TIMEOUT_MS,
          },
        );
      } catch (error) {
        if (error instanceof Error && error.name === "PostgresWriterReadOnlyError") {
          throw error;
        }
        const code =
          error instanceof Error && "code" in error && typeof error.code === "string"
            ? `${error.code}: `
            : "";
        const reason = redactSensitiveText(
          `${code}${error instanceof Error ? error.message : String(error)}`.replaceAll(
            store.input.connection,
            "[REDACTED]",
          ),
          { mode: "tools" },
        );
        throw new Error(
          `Cannot open PostgreSQL connection: ${reason}; verify database.postgres.connection and server availability.`,
          { cause: error },
        );
      }
    },
    schema: {
      bootstrap: (store, db) => {
        if (!store.schema.postgres) {
          throw new Error("Store has no PostgreSQL schema");
        }
        db.exec(postgresSchemaSql(store.schema, store.namespace!));
        const minReader = Math.min(
          store.schema.version,
          store.schema.minReader ?? store.schema.version,
        );
        if (minReader < store.schema.version) {
          db.exec("ALTER TABLE openclaw_schema_meta ADD COLUMN IF NOT EXISTS min_reader BIGINT");
          db.prepare(
            "INSERT INTO openclaw_schema_meta (store, version, store_id, min_reader) VALUES (?, ?, ?, ?)",
          ).run(store.schema.id, store.schema.version, store.storeId!, minReader);
        } else {
          db.prepare(
            "INSERT INTO openclaw_schema_meta (store, version, store_id) VALUES (?, ?, ?)",
          ).run(store.schema.id, store.schema.version, store.storeId!);
        }
      },
      migrate: (store, from, db) => {
        const withdrawal = store.schema.postgresWithdrawal;
        if (withdrawal && from === withdrawal.version) {
          db.exec(withdrawal.sql);
          db.prepare("UPDATE openclaw_schema_meta SET version = ? WHERE store = ?").run(
            store.schema.version,
            store.schema.id,
          );
          verifyAndRecordPostgresSchema(db, store.namespace!, store.schema);
          return;
        }
        if (from > store.schema.version) {
          throw new Error(
            `PostgreSQL ${store.schema.id} schema ${from} is newer than this build (expected ${store.schema.version}); use a compatible binary, or reverse-port with a compatible binary before downgrading.`,
          );
        }
        for (let version = from + 1; version <= store.schema.version; version++) {
          const migration = store.schema.postgresMigrations?.find(
            (step) => step.version === version,
          );
          if (!migration) {
            throw new Error(
              `Missing PostgreSQL ${store.schema.id} migration to version ${version}; use a compatible binary or restore a matching backup.`,
            );
          }
          const snapshot = readPostgresSchema(db, store.namespace!, store.schema.id);
          const schema = withPostgresSearchExtensions(store.schema, snapshot);
          verifyPostgresSchema(
            db,
            store.namespace!,
            {
              ...schema,
              version: version - 1,
              postgres: migration.fromSchema.postgres,
              postgresFragments: migration.fromSchema.postgresFragments,
              postgresWithoutOptionalColumn: migration.fromSchema.postgresWithoutOptionalColumn,
              postgresVectorDecoderVersion: migration.fromSchema.postgresVectorDecoderVersion,
              postgresVectorSearchVersion: migration.fromSchema.postgresVectorSearchVersion,
              postgresTextSearchVersion: migration.fromSchema.postgresTextSearchVersion,
            },
            snapshot,
          );
          if (
            migration.schema.postgresVectorSearchVersion === 2 &&
            migration.fromSchema.postgresVectorSearchVersion !== 2
          ) {
            for (const definition of [
              schema.search,
              ...Object.values(schema.searchExtensions ?? {}),
            ]) {
              if (definition) {
                admitPostgresSearch(db, definition, store.namespace!, 2);
              }
            }
          }
          store.beforeMigrate?.(
            db,
            version - 1,
            new Set(
              snapshot.catalog.filter((fact) => fact.kind === "table").map((fact) => fact.table),
            ),
          );
          db.exec(migration.sql);
          const minReader = Math.min(
            version,
            Math.max(
              snapshot.metadata.min_reader ?? snapshot.metadata.version,
              migration.minReader ?? version,
            ),
          );
          if (minReader < version) {
            db.exec("ALTER TABLE openclaw_schema_meta ADD COLUMN IF NOT EXISTS min_reader BIGINT");
          }
          if (minReader < version || snapshot.metadata.min_reader !== undefined) {
            db.prepare(
              "UPDATE openclaw_schema_meta SET version = ?, min_reader = ? WHERE store = ?",
            ).run(version, minReader < version ? minReader : null, store.schema.id);
          } else {
            db.prepare("UPDATE openclaw_schema_meta SET version = ? WHERE store = ?").run(
              version,
              store.schema.id,
            );
          }
          verifyAndRecordPostgresSchema(db, store.namespace!, {
            ...schema,
            version,
            postgres: migration.schema.postgres,
            postgresFragments: migration.schema.postgresFragments,
            postgresWithoutOptionalColumn: migration.schema.postgresWithoutOptionalColumn,
            postgresVectorDecoderVersion: migration.schema.postgresVectorDecoderVersion,
            postgresVectorSearchVersion: migration.schema.postgresVectorSearchVersion,
            postgresTextSearchVersion: migration.schema.postgresTextSearchVersion,
          });
        }
      },
    },
  },
};

export function runEngineWorkerWrite<T>(
  input: DatabaseEngineInput,
  operation: () => T,
  transaction: (operation: () => T) => T,
): T {
  return input ? transaction(operation) : operation();
}

export function runEngineStoreReadSnapshot<T>(
  db: Parameters<typeof getNodeSqliteKysely>[0] | PostgresSyncConnection,
  operation: () => T,
): T {
  return isPostgresSqlConnection(db)
    ? runSqliteReadSnapshotSync(db, operation)
    : runSqliteDeferredTransactionSync(db, operation);
}

export function beginEngineStoreReadSnapshot(db: DatabaseSync | PostgresSqlConnection): {
  close: () => void;
} {
  if (db.isTransaction) {
    throw new Error("Streaming read snapshot requires a dedicated connection");
  }
  // sqlite-allow-raw: The engine owns the explicit snapshot lifetime across asynchronous host ACKs.
  db.exec(
    isPostgresSqlConnection(db)
      ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
      : "BEGIN DEFERRED",
  );
  return {
    close() {
      if (db.isTransaction) {
        // sqlite-allow-raw: A read snapshot never publishes writes.
        db.exec("ROLLBACK");
      }
    },
  };
}
