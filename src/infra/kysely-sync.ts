import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { toUSVString } from "node:util";
import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import type {
  Compilable,
  CompiledQuery,
  Expression,
  Kysely,
  QueryResult,
  RawBuilder,
} from "kysely";
import {
  InsertQueryNode,
  Kysely as KyselyInstance,
  SelectQueryNode,
  sql as kyselySql,
  SqliteDialect,
} from "kysely";
import { isNodeVersionAtLeast, parseNodeReleaseVersion } from "../../node-version.mjs";
import {
  executeWithCachedStatement,
  installStatementInvalidation,
  kyselyByDatabase,
  queryErrorHandlerByDatabase,
} from "./kysely-sync-cache-state.js";
import {
  isPostgresSqlConnection,
  type EngineConnection,
  type PostgresSqlConnection,
} from "./sql-connection.js";
import {
  OpenClawPostgresDialect,
  sqliteNumberSetFragments,
  sqliteStringSetEntriesFragments,
  sqliteStringSetFragments,
} from "./sql-query-compiler.js";
import { sr01Insert, sr01Native } from "./sqlite-append-witness.js";
import { stageSqliteTransactionState } from "./sqlite-post-commit.js";
import { captureSqliteReaderOwner, retainSqliteReader } from "./sqlite-reader-lifecycle.js";

const nodeVersion = parseNodeReleaseVersion(process.versions.node);
const supportsRepreparedAll =
  !process.versions.bun &&
  ((nodeVersion?.major === 24 &&
    isNodeVersionAtLeast(nodeVersion, { major: 24, minor: 20, patch: 0 })) ||
    isNodeVersionAtLeast(nodeVersion, { major: 26, minor: 6, patch: 0 }));

export {
  clearNodeSqliteKyselyCacheForDatabase,
  enableNodeSqliteKyselyStatementCache,
} from "./kysely-sync-cache-state.js";

const compileOnlySqliteDialect = new SqliteDialect({
  database: async () => {
    throw new Error(
      "getNodeSqliteKysely() returns a compile-only Kysely facade; use executeSqliteQuerySync() to execute node:sqlite queries.",
    );
  },
});

const postgresKyselyByDatabase = new WeakMap<PostgresSqlConnection, Kysely<unknown>>();
const compileOnlyPostgresDialect = new OpenClawPostgresDialect({
  pool: async () => {
    throw new Error("getNodeSqliteKysely() returns a compile-only Kysely facade.");
  },
});

let compileOnlyPostgresKysely: Kysely<unknown> | undefined;

export function getCompileOnlyPostgresKysely<Database>(): Kysely<Database> {
  compileOnlyPostgresKysely ??= new KyselyInstance({ dialect: compileOnlyPostgresDialect });
  // SAFETY: this compile-only facade stores no rows; Database supplies the caller's schema types.
  return compileOnlyPostgresKysely as Kysely<Database>;
}

export function getNodeSqliteKysely<Database>(
  db: DatabaseSync | PostgresSqlConnection,
): Kysely<Database>;
export function getNodeSqliteKysely<Database>(db: EngineConnection): Kysely<Database>;
export function getNodeSqliteKysely<Database>(
  db: DatabaseSync | PostgresSqlConnection,
): Kysely<Database> {
  if (isPostgresSqlConnection(db)) {
    let kysely = postgresKyselyByDatabase.get(db);
    if (!kysely) {
      kysely = new KyselyInstance({ dialect: compileOnlyPostgresDialect });
      postgresKyselyByDatabase.set(db, kysely);
    }
    // SAFETY: this compile-only facade stores no rows; Database supplies the caller's schema types.
    return kysely as Kysely<Database>;
  }
  const existing = kyselyByDatabase.get(db) as Kysely<unknown> | undefined;
  if (existing) {
    return existing as Kysely<Database>;
  }
  const kysely = new KyselyInstance<Database>({
    dialect: compileOnlySqliteDialect,
  });
  kyselyByDatabase.set(db, kysely as Kysely<unknown>);
  return kysely;
}

export function encodeSqliteStringSet(values: readonly (string | null)[]): string {
  return JSON.stringify(
    values.map((value) => (value === null ? null : toUSVString(value))),
  ).replace(/\\(?:\\|u0000)/g, (escape) => (escape === "\\u0000" ? "\\x00" : escape));
}

export function sqliteStringSet(values: readonly string[]): RawBuilder<string> {
  /* kysely-allow-raw: JSON table-valued selection keeps one read snapshot and outer query ordering. */
  return kyselySql<string>(sqliteStringSetFragments, encodeSqliteStringSet(values));
}

export function sqliteNumberSet(values: readonly number[]): RawBuilder<number> {
  /* kysely-allow-raw: JSON table-valued selection keeps one prepared statement across batch sizes. */
  return kyselySql<number>(sqliteNumberSetFragments, JSON.stringify(values));
}

export function sqliteStringSetEntries(
  encoded: string | Expression<string>,
): RawBuilder<{ key: number; value: string | null }> {
  return kyselySql<{ key: number; value: string | null }>(sqliteStringSetEntriesFragments, encoded);
}

function reportNodeSqliteKyselyQueryError(db: DatabaseSync, error: unknown): void {
  try {
    queryErrorHandlerByDatabase.get(db)?.(error);
  } catch {}
}

function releaseSqliteIterator(
  iterator: Iterator<unknown>,
  reader: ReturnType<typeof retainSqliteReader>,
  failed: boolean,
  cleanupErrorMessage: string,
): void {
  let cleanupError: unknown;
  try {
    iterator.return?.();
  } catch (error) {
    cleanupError = error;
  }
  reader.release();
  if (!failed && cleanupError !== undefined) {
    throw toErrorObject(cleanupError, cleanupErrorMessage);
  }
}

function executeCompiledSqliteQuerySync<Row>(
  db: DatabaseSync | PostgresSqlConnection,
  compiledQuery: CompiledQuery<Row>,
  firstRowOnly = false,
  parameters = compiledQuery.parameters as SQLInputValue[],
): QueryResult<Row> {
  if (isPostgresSqlConnection(db)) {
    const result = db.query(compiledQuery.sql, parameters);
    // SAFETY: the compiled Kysely query defines Row; the bridge preserves its selected column names.
    const rows = (firstRowOnly ? result.rows.slice(0, 1) : result.rows) as Row[];
    return result.columns.length > 0
      ? { rows }
      : { rows: [], numAffectedRows: BigInt(result.rowCount) };
  }
  try {
    const sql = compiledQuery.sql;
    installStatementInvalidation(db);
    return executeWithCachedStatement(db, sql, parameters, (statement) => {
      if (firstRowOnly && SelectQueryNode.is(compiledQuery.query)) {
        // SAFETY: the compiled Kysely selection defines the native result row shape.
        const row = statement.get(...parameters) as Row | undefined;
        return { rows: row === undefined ? [] : [row] };
      }
      if (SelectQueryNode.is(compiledQuery.query) || statement.columns().length > 0) {
        if (supportsRepreparedAll) {
          // SAFETY: the compiled Kysely query defines the native result row shape.
          const end =
            sr01Insert(db) &&
            InsertQueryNode.is(compiledQuery.query) &&
            compiledQuery.query.into?.table.identifier.name === "transcript_events"
              ? sr01Native(db, "insert-all")
              : undefined;
          try {
            const rows = statement.all(...parameters) as Row[];
            end?.(true);
            return { rows };
          } catch (error) {
            end?.(false, error);
            throw error;
          }
        }
        const traced =
          sr01Insert(db) &&
          InsertQueryNode.is(compiledQuery.query) &&
          compiledQuery.query.into?.table.identifier.name === "transcript_events";
        const opening = traced ? sr01Native(db, "insert-iterate") : undefined;
        let iterator: ReturnType<typeof statement.iterate>;
        try {
          iterator = statement.iterate(...parameters);
        } catch (error) {
          opening?.(false, error);
          throw error;
        }
        opening?.(true);
        const reader = retainSqliteReader(db, "kysely eager query");
        let failed = false;
        let failure: unknown;
        const rows: Row[] = [];
        let advance = traced ? sr01Native(db, "insert-advance") : undefined;
        try {
          for (const row of iterator) {
            advance?.(true);
            advance = undefined;
            reader.progress();
            rows.push(row as Row);
            advance = traced ? sr01Native(db, "insert-advance") : undefined;
          }
          advance?.(true);
        } catch (error) {
          advance?.(false, error);
          failed = true;
          failure = error;
        }
        releaseSqliteIterator(iterator, reader, failed, "SQLite query cleanup failed");
        if (failed) {
          throw toErrorObject(failure, "SQLite query failed");
        }
        return { rows };
      }

      statement.setReadBigInts(true);
      let outcome: ReturnType<typeof statement.run>;
      const end =
        sr01Insert(db) &&
        InsertQueryNode.is(compiledQuery.query) &&
        compiledQuery.query.into?.table.identifier.name === "transcript_events"
          ? sr01Native(db, "insert-run")
          : undefined;
      try {
        outcome = statement.run(...parameters);
        end?.(true);
      } catch (error) {
        end?.(false, error);
        throw error;
      } finally {
        statement.setReadBigInts(false);
      }
      const { changes, lastInsertRowid } = outcome;
      const result: QueryResult<Row> = {
        numAffectedRows: BigInt(changes),
        rows: [],
      };
      if (InsertQueryNode.is(compiledQuery.query) && changes > 0) {
        return {
          ...result,
          insertId: BigInt(lastInsertRowid),
        };
      }
      return result;
    });
  } catch (error) {
    reportNodeSqliteKyselyQueryError(db, error);
    throw error;
  }
}

export function executeSqliteQuerySync<Row>(
  db: DatabaseSync | PostgresSqlConnection,
  query: Compilable<Row>,
): QueryResult<Row> {
  return executeCompiledSqliteQuerySync<Row>(db, query.compile());
}

type SqliteQueryBindingBuilder<Params, Row> = (
  parameter: <Value extends SQLInputValue>(read: (params: Params) => Value) => RawBuilder<Value>,
) => Compilable<Row>;

export function createSqliteQueryCache<
  Queries extends object,
  Connection extends DatabaseSync | PostgresSqlConnection = EngineConnection,
>(create: (database: Connection) => Queries): (database: Connection) => Queries {
  const queriesByDatabase = new WeakMap<Connection, Queries>();
  return (database) => {
    let queries = queriesByDatabase.get(database);
    if (queries === undefined) {
      queries = create(database);
      queriesByDatabase.set(database, queries);
    }
    return queries;
  };
}

export function compileSqliteQueryBindings<Params, Row = unknown>(
  build: SqliteQueryBindingBuilder<Params, Row>,
) {
  const bindings = new Map<unknown, (params: Params) => SQLInputValue>();
  const compiled = build((read) => {
    const marker = Symbol("sqlite-query-parameter");
    bindings.set(marker, read);
    /* kysely-allow-raw: a bound value expression, with no raw SQL or identifiers. */
    return kyselySql<ReturnType<typeof read>>`${marker}`;
  }).compile();
  const readers = compiled.parameters.map((value) => bindings.get(value) ?? (() => value));
  return {
    compiled,
    // SAFETY: Kysely bindings pass through unchanged; node:sqlite validates their runtime types.
    bind: (params: Params) => readers.map((read) => read(params)) as SQLInputValue[],
  };
}

export function prepareSqliteQuerySync<Params, Row = unknown>(
  db: DatabaseSync | PostgresSqlConnection,
  build: SqliteQueryBindingBuilder<Params, Row>,
): (params: Params) => QueryResult<Row> {
  const { compiled, bind } = compileSqliteQueryBindings(build);
  return (params) => executeCompiledSqliteQuerySync(db, compiled, false, bind(params));
}

export function prepareSqliteTerminalWrite<Params>(
  db: DatabaseSync,
  build: SqliteQueryBindingBuilder<Params, unknown>,
): (params: Params) => void {
  const { compiled, bind } = compileSqliteQueryBindings(build);
  return (params) => {
    const parameters = bind(params);
    installStatementInvalidation(db);
    try {
      executeWithCachedStatement(
        db,
        compiled.sql,
        parameters,
        (statement) => {
          statement.setReadBigInts(true);
          statement.run(...parameters);
        },
        (release) => {
          let released = false;
          const finish = () => {
            if (!released) {
              released = true;
              release();
            }
          };
          if (
            !stageSqliteTransactionState(db, {
              commit: finish,
              rollback: finish,
              invalidate: finish,
            })
          ) {
            throw new Error("Terminal SQLite writes require an owning publication scope");
          }
        },
      );
    } catch (error) {
      reportNodeSqliteKyselyQueryError(db, error);
      throw error;
    }
  };
}

export function prepareSqliteQueryTakeFirstSync<Params, Row = unknown>(
  db: DatabaseSync | PostgresSqlConnection,
  build: SqliteQueryBindingBuilder<Params, Row>,
): (params: Params) => Row | undefined {
  const { compiled, bind } = compileSqliteQueryBindings(build);
  return (params) => executeCompiledSqliteQuerySync<Row>(db, compiled, true, bind(params)).rows[0];
}

export function prepareSqliteQueryIterator<Params, Row = unknown>(
  db: DatabaseSync | PostgresSqlConnection,
  build: SqliteQueryBindingBuilder<Params, Row>,
): (params: Params) => IterableIterator<Row> {
  const { compiled, bind } = compileSqliteQueryBindings(build);
  return (params) => {
    const parameters = bind(params);
    return iterateSqliteQuerySync(db, {
      compile: () => ({ ...compiled, parameters }),
    });
  };
}

export function iterateSqliteQuerySync<Row>(
  db: DatabaseSync | PostgresSqlConnection,
  query: Compilable<Row>,
): IterableIterator<Row> {
  if (isPostgresSqlConnection(db)) {
    return (function* () {
      yield* executeCompiledSqliteQuerySync(db, query.compile()).rows;
    })();
  }
  const owner = captureSqliteReaderOwner();
  return (function* () {
    const compiledQuery = query.compile();
    const parameters = compiledQuery.parameters as SQLInputValue[];
    let releaseStatement: (() => void) | undefined;
    try {
      installStatementInvalidation(db);
      const iterator = executeWithCachedStatement(
        db,
        compiledQuery.sql,
        parameters,
        (statement) => {
          if (!SelectQueryNode.is(compiledQuery.query) && statement.columns().length === 0) {
            return undefined;
          }
          return statement.iterate(...parameters);
        },
        (release) => {
          releaseStatement = release;
        },
      );
      if (!iterator) {
        return;
      }
      const reader = retainSqliteReader(db, "kysely iterator", owner);
      let failed = false;
      try {
        for (const row of iterator) {
          reader.progress();
          yield row as Row;
        }
      } catch (error) {
        failed = true;
        throw toErrorObject(error, "SQLite iterator failed");
      } finally {
        releaseSqliteIterator(iterator, reader, failed, "SQLite iterator cleanup failed");
      }
    } catch (error) {
      reportNodeSqliteKyselyQueryError(db, error);
      throw error;
    } finally {
      releaseStatement?.();
    }
  })();
}

export function executeSqliteQueryTakeFirstSync<Row>(
  db: DatabaseSync | PostgresSqlConnection,
  query: Compilable<Row>,
): Row | undefined {
  return executeCompiledSqliteQuerySync(db, query.compile(), true).rows[0];
}
