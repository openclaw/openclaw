import type { DatabaseSync } from "node:sqlite";
import { quoteSqliteIdentifier as quote } from "../sqlite-schema-sql.js";
import { readAutoincrementHighWater } from "../sqlite-strict.js";

export type PortAllocationFact = { value: string; called: boolean };

export function readSqlitePortAllocation(
  db: DatabaseSync,
  table: string,
  column: string,
  autoIncrement: boolean,
): PortAllocationFact {
  const statement = db.prepare(`SELECT max(${quote(column)}) AS value FROM ${quote(table)}`);
  statement.setReadBigInts(true);
  let value = statement.get()?.value;
  if (autoIncrement) {
    const high = readAutoincrementHighWater(db, table);
    if (high !== null && (value === null || (typeof value === "bigint" && BigInt(high) > value))) {
      value = BigInt(high);
    }
  }
  if (value === 0n || value === 0) {
    return { value: "1", called: false };
  }
  return { value: String(value ?? 1), called: value !== null && value !== undefined };
}
