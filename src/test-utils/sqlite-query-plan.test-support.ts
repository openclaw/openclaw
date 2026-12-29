import type { SQLInputValue } from "node:sqlite";
import type { EngineConnection } from "../infra/sql-connection.js";
import { observeMainThreadReads } from "./main-thread-sql-spies.test-support.js";

function isBinding(value: unknown): value is SQLInputValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "bigint" ||
    ArrayBuffer.isView(value)
  );
}

export function observeQueries(
  pattern: RegExp,
  observe: (sql: string, params: SQLInputValue[]) => void,
) {
  const reads = observeMainThreadReads((sql, bindings) => {
    if (!pattern.test(sql)) {
      return;
    }
    if (!bindings.every(isBinding)) {
      throw new TypeError("Expected positional SQLite bindings for query plan inspection");
    }
    observe(sql, [...bindings]);
  });
  return { [Symbol.dispose]: reads.restore };
}

export function explainQueryPlan(
  db: EngineConnection,
  sql: string,
  params: readonly SQLInputValue[] = [],
): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  return rows
    .map((row) => (typeof row.detail === "string" ? row.detail : JSON.stringify(row.detail ?? "")))
    .join("\n");
}
