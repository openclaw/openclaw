import {
  expressionBuilder,
  sql,
  type AliasableExpression,
  type Expression,
  type RawBuilder,
  type SqlBool,
} from "kysely";
import { isPostgresSqlConnection, type EngineConnection } from "../sql-connection.js";

export function engineGreatest<T extends number | bigint>(
  db: EngineConnection,
  values: readonly [Expression<T>, Expression<T>, ...Expression<T>[]],
): AliasableExpression<T> {
  return expressionBuilder().fn<T>(isPostgresSqlConnection(db) ? "greatest" : "max", values);
}

export function engineLeast<T extends number | bigint>(
  db: EngineConnection,
  values: readonly [Expression<T>, Expression<T>, ...Expression<T>[]],
): AliasableExpression<T> {
  return expressionBuilder().fn<T>(isPostgresSqlConnection(db) ? "least" : "min", values);
}

export function engineStringPosition(
  db: EngineConnection,
  haystack: Expression<string | null>,
  needle: Expression<string | null>,
): AliasableExpression<number | null> {
  return expressionBuilder().fn<number | null>(isPostgresSqlConnection(db) ? "strpos" : "instr", [
    haystack,
    needle,
  ]);
}

export function engineNullSafeEqual(
  db: EngineConnection,
  left: Expression<unknown>,
  right: Expression<unknown>,
): RawBuilder<SqlBool> {
  return /* kysely-allow-raw: Engine-owned null-safe equality operator. */ sql<SqlBool>`${left} ${sql.raw(isPostgresSqlConnection(db) ? "is not distinct from" : "is")} ${right}`;
}
