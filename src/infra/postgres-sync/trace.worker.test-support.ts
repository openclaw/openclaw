import { DatabaseSync } from "node:sqlite";
import type { SqliteWorkerBackend } from "../sqlite-worker-contract.js";
import { PostgresSyncConnection } from "./connection.js";

export type TraceOperations = {
  query: { input: string; output: unknown };
};

export function createSqliteWorkerBackend(input: {
  connection: string;
  schema: string;
}): SqliteWorkerBackend<TraceOperations> {
  const anchor = new DatabaseSync(":memory:");
  const db = new PostgresSyncConnection(input.connection, input.schema, anchor, input.schema);
  const statement = db.prepare(
    "SELECT current_query() AS sql, current_setting('application_name') AS name, ?::int AS value",
  );
  return {
    execute(command) {
      if (command.input === "connect-failure") {
        const missing = new URL(input.connection);
        missing.pathname = "/" + input.schema + "_missing";
        return new PostgresSyncConnection(missing.href, input.schema, anchor, input.schema).close();
      }
      if (command.input === "sqlite") {
        return anchor.prepare("SELECT 1 AS value").get()?.value;
      }
      if (command.input === "read-only") {
        const reader = new PostgresSyncConnection(
          input.connection,
          input.schema,
          anchor,
          input.schema,
          { readOnly: true },
        );
        try {
          reader.exec("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
          const errors = [];
          for (const sql of ["SELECT 1 / 0", "SELECT 42"]) {
            try {
              reader.exec(sql);
            } catch (error) {
              errors.push(error instanceof Error ? error.message : "unknown");
            }
          }
          reader.exec("ROLLBACK");
          return errors;
        } finally {
          reader.close();
        }
      }
      if (command.input === "batch") {
        db.exec("BEGIN; SELECT 'not;a;command' AS value; ROLLBACK");
        return db.isTransaction;
      }
      const bulk = command.input === "bulk";
      if (bulk) {
        for (let i = 0; i < 1024; i++) {
          statement.get(i);
        }
      }
      const row = statement.get(bulk ? 0 : command.input);
      return {
        sql: row?.sql,
        name: row?.name,
        prepared: db.prepare("SELECT count(*)::int AS n FROM pg_prepared_statements").get()?.n,
      };
    },
    close() {
      db.close();
      anchor.close();
    },
  };
}
