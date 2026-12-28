import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { registerListener } from "../shared/listeners.js";
import {
  isPostgresSqlConnection,
  type EngineConnection,
  type SqlStatement,
} from "./sql-connection.js";

export const { kyselyByDatabase, queryErrorHandlerByDatabase } = resolveGlobalSingleton(
  Symbol.for("openclaw.sqliteKyselyCacheState"),
  () => ({
    kyselyByDatabase: new WeakMap<DatabaseSync, unknown>(),
    queryErrorHandlerByDatabase: new WeakMap<DatabaseSync, (error: unknown) => void>(),
  }),
);
const statementCacheSymbol = Symbol.for("openclaw.kyselySyncStatementCache");
const statementInvalidationSymbol = Symbol.for("openclaw.kyselySyncStatementInvalidation");
const statementCacheEnabledSymbol = Symbol.for("openclaw.kyselySyncStatementCacheEnabled");
const authorizerActiveSymbol = Symbol.for("openclaw.kyselySyncAuthorizerActive");
const disposeCallbacksSymbol = Symbol.for("openclaw.sqliteDisposeCallbacks");
const disposeGuardsSymbol = Symbol.for("openclaw.sqliteDisposeGuards");
const statementCacheCapacity = 64;
const statementCacheEntryBytes = 64 * 1024;
const liveStatementCaches = isMainThread
  ? resolveGlobalSingleton(
      Symbol.for("openclaw.mainThreadSqliteStatementCaches"),
      () => new Set<WeakRef<StatementCache>>(),
    )
  : undefined;

type SqliteAuthorizer = Parameters<DatabaseSync["setAuthorizer"]>[0];
type SqliteDisposeReason = "close" | "replace";
type SqliteDisposalPhase = "preflight" | "native";
type SqliteDisposeGuard = (phase: SqliteDisposalPhase) => void;

type StatementCache = {
  statements: Map<string, StatementSync>;
  candidates: Set<string>;
  active: WeakSet<StatementSync>;
  diagnosticRef?: WeakRef<StatementCache>;
};

type StatementCacheOwner = DatabaseSync & {
  [statementCacheSymbol]?: StatementCache;
  [statementInvalidationSymbol]?: true;
  [statementCacheEnabledSymbol]?: true;
  [authorizerActiveSymbol]?: boolean;
  [disposeCallbacksSymbol]?: Set<(reason: SqliteDisposeReason) => void>;
  [disposeGuardsSymbol]?: Set<SqliteDisposeGuard>;
};

export function disposeSqliteStatement(statement: StatementSync & Partial<Disposable>): void {
  statement[Symbol.dispose]?.();
}

function clearStatementCache(owner: StatementCacheOwner): void {
  const cache = owner[statementCacheSymbol];
  delete owner[statementCacheSymbol];
  if (!cache) {
    return;
  }
  if (cache.diagnosticRef) {
    liveStatementCaches?.delete(cache.diagnosticRef);
  }
  for (const statement of cache.statements.values()) {
    if (!cache.active.has(statement)) {
      disposeSqliteStatement(statement);
    }
  }
}

export function sampleMainThreadSqliteCachedStatements(): number | undefined {
  if (!liveStatementCaches) {
    return undefined;
  }
  let count = 0;
  for (const reference of liveStatementCaches) {
    const cache = reference.deref();
    if (cache) {
      count += cache.statements.size;
    } else {
      liveStatementCaches.delete(reference);
    }
  }
  return count;
}

export function registerNodeSqliteDisposeCallback(
  db: DatabaseSync,
  callback: (reason: SqliteDisposeReason) => void,
): () => void {
  const owner: StatementCacheOwner = db;
  installStatementInvalidation(owner);
  return registerListener((owner[disposeCallbacksSymbol] ??= new Set()), callback);
}

export function registerNodeSqliteDisposeGuard(
  db: DatabaseSync,
  guard: SqliteDisposeGuard,
): () => void {
  const owner: StatementCacheOwner = db;
  installStatementInvalidation(owner);
  return registerListener((owner[disposeGuardsSymbol] ??= new Set()), guard);
}

export function assertNodeSqliteDisposalAllowed(
  owner: StatementCacheOwner,
  phase: SqliteDisposalPhase = "preflight",
): void {
  for (const guard of owner[disposeGuardsSymbol] ?? []) {
    guard(phase);
  }
}

export function disposeNodeSqliteDependents(
  owner: StatementCacheOwner,
  reason: SqliteDisposeReason = "close",
  phase: SqliteDisposalPhase = "preflight",
): void {
  assertNodeSqliteDisposalAllowed(owner, phase);
  for (const callback of owner[disposeCallbacksSymbol] ?? []) {
    callback(reason);
  }
}

export function registerNodeSqliteKyselyQueryErrorHandler(
  db: DatabaseSync,
  handler: (error: unknown) => void,
): void {
  queryErrorHandlerByDatabase.set(db, handler);
}

export function clearNodeSqliteKyselyCacheForDatabase(db: DatabaseSync): void {
  clearStatementCache(db);
  kyselyByDatabase.delete(db);
  queryErrorHandlerByDatabase.delete(db);
}

export function installStatementInvalidation(owner: StatementCacheOwner): void {
  if (owner[statementInvalidationSymbol]) {
    return;
  }
  if (typeof owner.setAuthorizer === "function") {
    const setAuthorizer = owner.setAuthorizer.bind(owner);
    Object.defineProperty(owner, "setAuthorizer", {
      configurable: true,
      writable: true,
      value(this: StatementCacheOwner, callback: SqliteAuthorizer): void {
        setAuthorizer(callback);
        this[authorizerActiveSymbol] = callback !== null;
        clearStatementCache(this);
      },
    });
  }
  if (typeof owner.deserialize === "function") {
    const deserialize = owner.deserialize.bind(owner);
    Object.defineProperty(owner, "deserialize", {
      configurable: true,
      writable: true,
      value(this: StatementCacheOwner, ...args: Parameters<DatabaseSync["deserialize"]>): void {
        disposeNodeSqliteDependents(this, "replace", "native");
        try {
          deserialize(...args);
        } finally {
          clearStatementCache(this);
        }
      },
    });
  }
  for (const method of ["close", Symbol.dispose] as const) {
    if (typeof owner[method] === "function") {
      const dispose = owner[method].bind(owner);
      Object.defineProperty(owner, method, {
        configurable: true,
        writable: true,
        value(this: StatementCacheOwner): void {
          disposeNodeSqliteDependents(this, "close", "native");
          clearNodeSqliteKyselyCacheForDatabase(this);
          return dispose();
        },
      });
    }
  }
  Object.defineProperty(owner, statementInvalidationSymbol, {
    configurable: true,
    value: true,
  });
}

export function enableNodeSqliteKyselyStatementCache(db: DatabaseSync): void {
  const owner: StatementCacheOwner = db;
  installStatementInvalidation(owner);
  owner[statementCacheEnabledSymbol] = true;
}

function queryFitsStatementCache(sql: string, parameters: readonly SQLInputValue[]): boolean {
  let bytes = Buffer.byteLength(sql);
  if (bytes > statementCacheEntryBytes) {
    return false;
  }
  for (const parameter of parameters) {
    if (typeof parameter === "string") {
      if (parameter.length > statementCacheEntryBytes - bytes) {
        return false;
      }
      bytes += Buffer.byteLength(parameter);
    } else if (ArrayBuffer.isView(parameter)) {
      bytes += parameter.byteLength;
    }
    if (bytes > statementCacheEntryBytes) {
      return false;
    }
  }
  return true;
}

export function executeWithCachedStatement<Result>(
  db: EngineConnection,
  sql: string,
  parameters: readonly SQLInputValue[],
  execute: (statement: SqlStatement) => Result,
  scheduleRelease?: (release: () => void) => void,
): Result {
  if (isPostgresSqlConnection(db)) {
    return execute(db.prepare(sql));
  }
  const owner: StatementCacheOwner = db;
  const executeLeased = (statement: StatementSync, release: () => void): Result => {
    if (scheduleRelease) {
      try {
        scheduleRelease(release);
      } catch (error) {
        release();
        throw error;
      }
      return execute(statement);
    }
    try {
      return execute(statement);
    } finally {
      release();
    }
  };
  if (
    !owner[statementCacheEnabledSymbol] ||
    owner[authorizerActiveSymbol] ||
    !queryFitsStatementCache(sql, parameters)
  ) {
    const statement = db.prepare(sql);
    return executeLeased(statement, () => disposeSqliteStatement(statement));
  }
  let cache = owner[statementCacheSymbol];
  if (!cache) {
    cache = {
      statements: new Map(),
      candidates: new Set(),
      active: new WeakSet(),
    };
    Object.defineProperty(owner, statementCacheSymbol, {
      configurable: true,
      value: cache,
    });
    if (liveStatementCaches) {
      cache.diagnosticRef = new WeakRef(cache);
      liveStatementCaches.add(cache.diagnosticRef);
    }
  }

  const cached = cache.statements.get(sql);
  let statement: StatementSync;
  if (cached && !cache.active.has(cached)) {
    cache.statements.delete(sql);
    cache.statements.set(sql, cached);
    statement = cached;
  } else {
    statement = db.prepare(sql);
    if (!cached && cache.candidates.delete(sql)) {
      cache.statements.set(sql, statement);
      if (cache.statements.size > statementCacheCapacity) {
        const oldest = cache.statements.entries().next().value!;
        cache.statements.delete(oldest[0]);
        if (!cache.active.has(oldest[1])) {
          disposeSqliteStatement(oldest[1]);
        }
      }
    } else if (!cached) {
      cache.candidates.add(sql);
      if (cache.candidates.size > statementCacheCapacity) {
        const oldestCandidate = cache.candidates.values().next().value;
        if (oldestCandidate !== undefined) {
          cache.candidates.delete(oldestCandidate);
        }
      }
    }
  }

  cache.active.add(statement);
  return executeLeased(statement, () => {
    cache.active.delete(statement);
    if (owner[statementCacheSymbol] !== cache || cache.statements.get(sql) !== statement) {
      disposeSqliteStatement(statement);
    }
  });
}
