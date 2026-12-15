import type { SQLInputValue, StatementSync } from "node:sqlite";
import { vi } from "vitest";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import type { EngineConnection } from "../infra/sql-connection.js";

export function observeQueries(
  pattern: RegExp,
  observe: (sql: string, params: SQLInputValue[]) => void,
) {
  const prototype = requireNodeSqlite().StatementSync.prototype;
  const observers = (["get", "all", "iterate"] as const).map((method) => {
    const original = prototype[method];
    return vi.spyOn(prototype, method).mockImplementation(
      new Proxy(original, {
        apply(target, receiver: StatementSync, params) {
          if (pattern.test(receiver.sourceSQL)) {
            observe(receiver.sourceSQL, params);
          }
          return Reflect.apply(target, receiver, params);
        },
      }),
    );
  });
  return { [Symbol.dispose]: () => observers.forEach((observer) => observer.mockRestore()) };
}

export function explainQueryPlan(
  db: EngineConnection,
  sql: string,
  params: readonly SQLInputValue[] = [],
): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
    detail?: unknown;
  }>;
  return rows
    .map((row) => (typeof row.detail === "string" ? row.detail : JSON.stringify(row.detail ?? "")))
    .join("\n");
}
