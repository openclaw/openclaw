import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { isMainThread, threadId } from "node:worker_threads";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { observeGcSamples } from "../gc-observer.js";
import { pruneMapToMaxSize } from "../map-size.js";
import type { SqlConnection, SqlStatement } from "../sql-connection.js";
import { currentSqliteOperationTiming } from "../sqlite-reader-lifecycle.js";
import type { DatabaseEngineId } from "./types.js";

const DEFAULT_SLOW_DATABASE_STATEMENT_MS = 100;
const SLOW_STATEMENT_SQL_PREVIEW_CHARS = 512;

type SlowDatabaseStatementEvent = {
  engine: DatabaseEngineId;
  id: string;
  operation: string;
  sql: string;
  durationMs: number;
  rows?: number;
  changes?: number;
  outcome: "ok" | "error";
  threadId: number;
  isMainThread: boolean;
};

type Kind = "statement" | "request";
const channels = {
  statement: channel("openclaw.database.statement"),
  slowStatement: channel("openclaw.database.slow_statement"),
  request: channel("openclaw.database.request"),
};
let databaseLog: ReturnType<typeof createSubsystemLogger> | undefined;
function getDatabaseLogger() {
  databaseLog ??= createSubsystemLogger("database");
  return databaseLog;
}

function summarizeNormalizedSql(normalized: string): { id: string; operation: string } {
  return {
    id: normalized ? createHash("sha256").update(normalized).digest("hex").slice(0, 16) : "other",
    operation:
      /^(SELECT|INSERT|UPDATE|DELETE|WITH|SAVEPOINT|RELEASE|ROLLBACK|PRAGMA|BEGIN|COMMIT)\b/i
        .exec(normalized)?.[1]
        ?.toUpperCase() ?? "OTHER",
  };
}

function reportSlowDatabaseStatement(params: {
  engine: DatabaseEngineId;
  normalizedSql: string;
  durationMs: number;
  outcome: "ok" | "error";
  rows?: number;
  changes?: number;
}): void {
  const { id, operation } = summarizeNormalizedSql(params.normalizedSql);
  const warningFields = {
    engine: params.engine,
    id,
    operation,
    durationMs: Math.round(params.durationMs * 100) / 100,
    ...(params.rows !== undefined ? { rows: params.rows } : {}),
    ...(params.changes !== undefined ? { changes: params.changes } : {}),
    outcome: params.outcome,
    threadId,
    isMainThread,
  };
  getDatabaseLogger().warn("slow database statement", { ...warningFields, consoleMessage: false });
  if (channels.slowStatement.hasSubscribers) {
    const event: SlowDatabaseStatementEvent = {
      ...warningFields,
      sql:
        params.normalizedSql.length > SLOW_STATEMENT_SQL_PREVIEW_CHARS
          ? `${params.normalizedSql.slice(0, SLOW_STATEMENT_SQL_PREVIEW_CHARS)}…`
          : params.normalizedSql,
    };
    channels.slowStatement.publish(event);
  }
}
const observedConnections = new WeakSet<SqlConnection>();
let statementTiming:
  | ((sql: string, durationMs: number, rows?: number, changes?: number) => void)
  | undefined;

export function attributesSqliteStatements(operationLabel: string): boolean {
  return (
    operationLabel.startsWith("session.transcript.") ||
    operationLabel.startsWith("sessions.transcript-") ||
    operationLabel.startsWith("session.metadata.") ||
    operationLabel.startsWith("session.cold.") ||
    operationLabel.startsWith("trajectory.") ||
    operationLabel.startsWith("audit.writer.") ||
    operationLabel.startsWith("knowledge.") ||
    operationLabel === "session.actor.appendTranscriptEvent" ||
    operationLabel === "session.archive.materialize" ||
    operationLabel === "session.lifecycle.delete" ||
    operationLabel === "cold transcript selection" ||
    operationLabel === "cold transcript snapshot" ||
    operationLabel === "session transcript search" ||
    operationLabel === "sessions.history.read" ||
    operationLabel === "session context snapshot read"
  );
}

export function startSqliteStatementTiming(collectGc = false) {
  const previous = statementTiming;
  let callbackGcMs: number | undefined;
  let stopGc: (() => void) | undefined;
  if (collectGc) {
    try {
      stopGc = observeGcSamples((samples) => {
        for (const sample of samples) {
          callbackGcMs = (callbackGcMs ?? 0) + sample.durationMs;
        }
      });
      callbackGcMs = stopGc ? 0 : undefined;
    } catch {}
  }

  const statements = new Map<
    string,
    {
      count: number;
      totalMs: number;
      maxMs: number;
      rows?: number;
      changes?: number;
    }
  >();
  let count = 0;
  let totalMs = 0;
  let maxMs = 0;
  let slowestSql: string | undefined;
  statementTiming = (sql, durationMs, rows, changes) => {
    count++;
    totalMs += durationMs;
    if (slowestSql === undefined || durationMs > maxMs) {
      slowestSql = sql;
    }
    const key = statements.has(sql) || statements.size < 32 ? sql : "";
    const entry = statements.get(key) ?? { count: 0, totalMs: 0, maxMs: 0 };
    statements.set(key, entry);
    maxMs = Math.max(maxMs, durationMs);
    if (rows !== undefined) {
      entry.rows = (entry.rows ?? 0) + rows;
    }
    if (changes !== undefined) {
      entry.changes = (entry.changes ?? 0) + changes;
    }
    entry.count++;
    entry.totalMs += durationMs;
    entry.maxMs = Math.max(entry.maxMs, durationMs);
  };
  return () => {
    statementTiming = previous;
    try {
      stopGc?.();
    } catch {
      callbackGcMs = undefined;
    }
    return {
      totalMs,
      callbackGcMs,
      summarize() {
        const identity = (sql: string) =>
          sql
            ? summarizeNormalizedSql(normalizeSql("sqlite", sql))
            : { id: "other", operation: "OTHER" };
        return {
          count,
          maxMs,
          slowest: slowestSql === undefined ? undefined : { ...identity(slowestSql), maxMs },
          statements: [...statements]
            .toSorted((left, right) => right[1].totalMs - left[1].totalMs)
            .slice(0, 5)
            .map(([sql, entry]) =>
              Object.assign(identity(sql), entry, {
                totalMs: Math.round(entry.totalMs * 100) / 100,
                maxMs: Math.round(entry.maxMs * 100) / 100,
              }),
            ),
          omittedGroups: Math.max(0, statements.size - 5),
        };
      },
    };
  };
}

const MAX_NORMALIZED_SQL_CACHE_ENTRIES = 2048;
const MAX_NORMALIZED_SQL_CACHE_CHARS = 16_384;
const normalizedSqlCaches: Record<DatabaseEngineId, Map<string, string>> = {
  sqlite: new Map(),
  postgres: new Map(),
};

const SQL_LINE_COMMENT_RE = /--[^\r\n]*/y;
const SQL_PG_ESCAPED_LITERAL_RE = /[eE]'(?:\\[\s\S]|''|[^'\\])*(?:'|$)/y;
const SQL_LITERAL_RE = /(?:[uU]&)?'(?:''|[^'])*(?:'|$)/y;
const SQL_DOLLAR_RE = /\$(?:[A-Za-z_][\w]*)?\$/y;
const SQL_IDENTIFIER_RE = /"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/y;
const SQL_NUMBER_RE = /(?:0x[\da-f]+|\d+(?:\.\d*)?(?:e[+-]?\d+)?)(?!\w)/iy;

function isWordOrDollarCode(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function matchSticky(re: RegExp, sql: string, index: number): string | undefined {
  re.lastIndex = index;
  return re.exec(sql)?.[0];
}

function computeNormalizedSql(engine: DatabaseEngineId, sql: string): string {
  const parts: string[] = [];
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      parts.push(sql.slice(plainStart, end));
    }
  };
  for (let i = 0; i < sql.length;) {
    const code = sql.charCodeAt(i);
    if (code === 47 && sql.charCodeAt(i + 1) === 42) {
      flushPlain(i);
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.charCodeAt(i) === 47 && sql.charCodeAt(i + 1) === 42) {
          depth++;
          i += 2;
        } else if (sql.charCodeAt(i) === 42 && sql.charCodeAt(i + 1) === 47) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      parts.push(" ");
      plainStart = i;
      continue;
    }
    if (code === 45 && sql.charCodeAt(i + 1) === 45) {
      const token = matchSticky(SQL_LINE_COMMENT_RE, sql, i);
      if (token) {
        flushPlain(i);
        i += token.length;
        parts.push(" ");
        plainStart = i;
        continue;
      }
    }
    if (
      code === 39 ||
      (engine === "postgres" && (code === 101 || code === 69) && sql.charCodeAt(i + 1) === 39) ||
      ((code === 117 || code === 85) &&
        sql.charCodeAt(i + 1) === 38 &&
        sql.charCodeAt(i + 2) === 39)
    ) {
      const token =
        (engine === "postgres" ? matchSticky(SQL_PG_ESCAPED_LITERAL_RE, sql, i) : undefined) ??
        matchSticky(SQL_LITERAL_RE, sql, i);
      if (token) {
        flushPlain(i);
        i += token.length;
        parts.push("?");
        plainStart = i;
        continue;
      }
    }
    if (code === 36) {
      const dollar = matchSticky(SQL_DOLLAR_RE, sql, i);
      if (dollar) {
        flushPlain(i);
        const end = sql.indexOf(dollar, i + dollar.length);
        i = end < 0 ? sql.length : end + dollar.length;
        parts.push("?");
        plainStart = i;
        continue;
      }
    }
    if (code === 34 || code === 96 || code === 91) {
      const token = matchSticky(SQL_IDENTIFIER_RE, sql, i);
      if (token) {
        flushPlain(i);
        i += token.length;
        parts.push(token);
        plainStart = i;
        continue;
      }
    }
    if (code >= 48 && code <= 57 && (i === 0 || !isWordOrDollarCode(sql.charCodeAt(i - 1)))) {
      const token = matchSticky(SQL_NUMBER_RE, sql, i);
      if (token) {
        flushPlain(i);
        i += token.length;
        parts.push("?");
        plainStart = i;
        continue;
      }
    }
    i++;
  }
  flushPlain(sql.length);
  return parts.join("").replace(/\s+/g, " ").trim();
}

function normalizeSql(engine: DatabaseEngineId, sql: string): string {
  if (sql.length > MAX_NORMALIZED_SQL_CACHE_CHARS) {
    return computeNormalizedSql(engine, sql);
  }
  const cache = normalizedSqlCaches[engine];
  const cached = cache.get(sql);
  if (cached !== undefined) {
    cache.delete(sql);
    cache.set(sql, cached);
    return cached;
  }
  const normalized = computeNormalizedSql(engine, sql);
  cache.set(sql, normalized);
  pruneMapToMaxSize(cache, MAX_NORMALIZED_SQL_CACHE_ENTRIES);
  return normalized;
}

function completeStatementObservation(params: {
  engine: DatabaseEngineId;
  sql: string;
  durationMs: number;
  outcome: "ok" | "error";
  rows?: number;
  changes?: number;
  timing?: typeof statementTiming;
}): void {
  params.timing?.(params.sql, params.durationMs, params.rows, params.changes);
  const isSlow = params.durationMs >= DEFAULT_SLOW_DATABASE_STATEMENT_MS;
  const hasSubscribers = channels.statement.hasSubscribers;
  if (!isSlow && !hasSubscribers) {
    return;
  }
  const normalizedSql = normalizeSql(params.engine, params.sql);
  if (isSlow) {
    reportSlowDatabaseStatement({
      engine: params.engine,
      normalizedSql,
      durationMs: params.durationMs,
      outcome: params.outcome,
      rows: params.rows,
      changes: params.changes,
    });
  }
  if (hasSubscribers) {
    channels.statement.publish({
      engine: params.engine,
      sql: normalizedSql,
      threadId,
      outcome: params.outcome,
      durationMs: params.durationMs,
    });
  }
}

export function observeDatabaseOperation<T>(
  engine: DatabaseEngineId,
  kind: Kind,
  sql: string | undefined,
  operation: () => T,
  resultKind?: "get" | "all" | "run",
): T {
  const target = channels[kind];
  const timing = engine === "sqlite" && kind === "statement" ? statementTiming : undefined;
  const trackSlowStatement = kind === "statement" && sql !== undefined;
  if (!target.hasSubscribers && !timing && !trackSlowStatement) {
    return operation();
  }
  const started = performance.now();
  let outcome: "ok" | "error" = "error";
  let rows: number | undefined;
  let changes: number | undefined;
  try {
    const result = operation();
    outcome = "ok";
    if (resultKind === "run") {
      // SAFETY: the connection wrapper supplies run only for SqlStatement.run results.
      changes = Number((result as ReturnType<SqlStatement["run"]>).changes);
    }
    rows =
      resultKind === "all" && Array.isArray(result)
        ? result.length
        : resultKind === "get"
          ? Number(result !== undefined)
          : undefined;
    return result;
  } finally {
    const durationMs = performance.now() - started;
    if (trackSlowStatement) {
      const totals =
        engine === "postgres" ? currentSqliteOperationTiming()?.transactions : undefined;
      if (totals) {
        const phase = totals.postgresPhase ?? "statementMs";
        totals.postgresTiming ??= {};
        totals.postgresTiming[phase] = (totals.postgresTiming[phase] ?? 0) + durationMs;
      }
      completeStatementObservation({
        engine,
        sql,
        durationMs,
        outcome,
        rows,
        changes,
        timing,
      });
    } else if (target.hasSubscribers) {
      target.publish({
        engine,
        sql: undefined,
        threadId,
        outcome,
        durationMs,
      });
    }
  }
}

export function observeDatabaseRequest<T>(
  engine: DatabaseEngineId,
  operation: () => Promise<T>,
): Promise<T> {
  const target = channels.request;
  if (!target.hasSubscribers) {
    return operation();
  }
  return (async () => {
    const started = performance.now();
    let outcome = "error";
    try {
      const result = await operation();
      outcome = "ok";
      return result;
    } finally {
      target.publish({ engine, threadId, outcome, durationMs: performance.now() - started });
    }
  })();
}

export function observeConnection<T extends SqlConnection>(db: T): T {
  if (observedConnections.has(db)) {
    return db;
  }
  observedConnections.add(db);
  const exec = db.exec.bind(db);
  const prepare = db.prepare.bind(db);
  db.exec = (sql) => observeDatabaseOperation("sqlite", "statement", sql, () => exec(sql));
  db.prepare = (sql) => {
    const statement = prepare(sql);
    for (const key of ["get", "all", "run"] as const) {
      const execute = statement[key].bind(statement);
      Object.defineProperty(statement, key, {
        configurable: true,
        writable: true,
        value: (...parameters: Parameters<typeof execute>) =>
          observeDatabaseOperation("sqlite", "statement", sql, () => execute(...parameters), key),
      });
    }
    const iterate = statement.iterate.bind(statement);
    statement.iterate = (...parameters) => {
      const iterator = iterate(...parameters);
      const timing = statementTiming;
      let durationMs = 0;
      let rows = 0;
      let executed = false;
      let finished = false;
      const finish = (outcome: "ok" | "error") => {
        if (finished) {
          return;
        }
        finished = true;
        if (executed) {
          completeStatementObservation({
            engine: "sqlite",
            sql,
            durationMs,
            outcome,
            rows,
            timing,
          });
        }
      };
      const step = (operation: () => ReturnType<typeof iterator.next>) => {
        if (finished) {
          return operation();
        }
        const started = performance.now();
        try {
          const result = operation();
          durationMs += performance.now() - started;
          if (result.done) {
            finish("ok");
          } else {
            rows++;
          }
          return result;
        } catch (error) {
          durationMs += performance.now() - started;
          finish("error");
          throw error;
        }
      };
      const observed: typeof iterator = {
        next: (...args) => {
          executed = true;
          return step(() => iterator.next(...args));
        },
        return: (value) => step(() => iterator.return?.(value) ?? { done: true, value }),
        [Symbol.iterator]() {
          return this;
        },
      };
      Object.setPrototypeOf(observed, Object.getPrototypeOf(iterator));
      return observed;
    };
    return statement;
  };
  return db;
}
