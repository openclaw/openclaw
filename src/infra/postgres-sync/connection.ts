import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { receiveMessageOnPort, threadId, workerData } from "node:worker_threads";
import { assertEngineStoreExecutionAllowed } from "../database-engine/admission-scope.js";
import { observeDatabaseOperation } from "../database-engine/observation.js";
import {
  POSTGRES_BUSY_SERVER_GRACE_MS,
  POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS,
  POSTGRES_STATEMENT_TIMEOUT_MS,
} from "../database-engine/policy.js";
import type {
  PostgresSqlConnection,
  PostgresTransactionOptions,
  SqlStatement,
} from "../sql-connection.js";
import { sqlPublicationAnchor } from "../sql-connection.js";
import {
  beginSqliteDatabaseWrite,
  finishSqliteDatabaseWrite,
} from "../sqlite-database-admission.js";
import { withSqlitePostCommitPublications } from "../sqlite-post-commit.js";
import { currentSqliteOperationTiming } from "../sqlite-reader-lifecycle.js";
import { SqliteWorkerError } from "../sqlite-worker-contract.js";
import { recordWorkerMessage } from "../worker-message-metrics.js";
import {
  createPostgresBridge,
  postgresBridgeReuseKey,
  takePreparedPostgresBridge,
} from "./bridge-prestart.js";
import {
  takeIdlePostgresBridge,
  retainIdlePostgresBridge,
  POSTGRES_IDLE_VALIDATION_MS,
} from "./idle-bridges.js";
import { recordPostgresPoolFailure } from "./pool-state.js";
import {
  decodePostgresError,
  decodePostgresRows,
  isPostgresConnectionError,
  preparePostgresQuery,
  validatePostgresBindings,
  type BridgeReply,
  type BridgeCommand,
  type PostgresResult,
  type PostgresBridge,
} from "./protocol.js";
import { isCommittingPostgresReadSnapshot, runPostgresTransactionSync } from "./transaction.js";

const carrier: { dedicatedPostgresWriter?: boolean } | null = workerData;
const dedicatedWriter = carrier?.dedicatedPostgresWriter === true;
const MAX_TRACED_STATEMENTS_PER_REQUEST = 1024;

function tracePostgresOperation() {
  const postgres = currentSqliteOperationTiming()?.transactions.postgres;
  if (postgres) {
    postgres.used = true;
  }
  return postgres;
}

export class PostgresSyncConnection implements PostgresSqlConnection {
  isOpen = true;
  isTransaction = false;
  mutationRevision = 0;
  traceStore?: string;
  readonly advisoryLockKey: bigint;
  private bridge?: PostgresBridge;
  private idleCheckout?: "reconnect" | "validate";
  private lastResponseAt = Date.now();
  private readonly bridgeParameters: Parameters<typeof createPostgresBridge>[0];
  private failure: Error | undefined;
  private retireWriter = false;
  private outcomeUnknown = true;
  private readOnlyTransaction = false;
  private pendingWrite = false;
  private readonly mainThread = threadId === 0;
  private readonly reuseKey?: string;
  private readonly admissionReadOnly: boolean;
  private readonly readerDeadline?: number;
  private maintenance = false;

  constructor(
    url: string,
    readonly schema: string,
    readonly anchor: DatabaseSync,
    readonly storeId: string,
    options?: {
      lockTimeoutMs?: number;
      statementTimeoutMs?: number;
      reuse?: boolean;
      readOnly?: boolean;
      requireWritable?: boolean;
      readerTimeoutMs?: number;
    },
  ) {
    assertEngineStoreExecutionAllowed();
    this.admissionReadOnly = options?.readOnly === true;
    if (options?.readerTimeoutMs !== undefined) {
      this.readerDeadline = performance.now() + options.readerTimeoutMs;
    }
    Object.defineProperty(this, Symbol.for("openclaw.postgres-sync-connection"), { value: true });
    this.advisoryLockKey = createHash("sha256").update(storeId).digest().readBigInt64BE();
    this.bridgeParameters = { url, schema, storeId, ...options };
    this.reuseKey = options?.reuse ? postgresBridgeReuseKey(this.bridgeParameters) : undefined;
    this.connect();
  }

  private connect(): PostgresBridge {
    tracePostgresOperation();
    const idle =
      this.reuseKey && !this.retireWriter ? takeIdlePostgresBridge(this.reuseKey) : undefined;
    const bridge =
      idle?.bridge ??
      takePreparedPostgresBridge(this.bridgeParameters) ??
      createPostgresBridge(this.bridgeParameters);
    this.bridge = bridge;
    this.idleCheckout = idle ? (idle.validate ? "validate" : "reconnect") : undefined;
    bridge.port.unref();
    if (idle && !this.bridgeParameters.requireWritable) {
      return bridge;
    }
    try {
      this.request({ operation: "connect", schema: this.schema });
      this.retireWriter = false;
    } catch (error) {
      this.isOpen = this.retireWriter;
      this.isTransaction = false;
      this.bridge = undefined;
      bridge.port.close();
      throw error;
    }
    return bridge;
  }

  runTransaction<T>(
    operation: () => T,
    options?: PostgresTransactionOptions,
    ...modes: [readOnly?: boolean, reserved?: boolean]
  ): T {
    const previous = this.maintenance;
    this.maintenance = previous || options?.maintenance === true;
    try {
      return runPostgresTransactionSync(
        this,
        operation,
        options,
        this.admissionReadOnly || modes[0],
        modes[1],
      );
    } finally {
      this.maintenance = previous;
    }
  }

  readRecoveryGeneration(lock = false): string {
    return this.request(
      { operation: "recovery-generation", schema: this.schema, storeId: this.storeId, lock },
      false,
    );
  }

  private loseConnection(reason?: Error): Error {
    const unconfirmedReadClose = this.outcomeUnknown && isCommittingPostgresReadSnapshot(this);
    if (!this.failure && this.outcomeUnknown && !unconfirmedReadClose) {
      this.pendingWrite = true;
      beginSqliteDatabaseWrite(sqlPublicationAnchor(this), true);
    }
    this.finishWrite();
    this.failure ??=
      reason ??
      (unconfirmedReadClose
        ? new Error("PostgreSQL connection lost; read-only transaction close unconfirmed")
        : this.outcomeUnknown
          ? new SqliteWorkerError("PostgreSQL connection lost; outcome unknown", "outcome-unknown")
          : new Error("PostgreSQL connection lost; transaction rolled back"));
    const bridge = this.bridge;
    if (bridge?.nextStep && !this.failure.message.includes(bridge.nextStep)) {
      this.failure.message += ` Run ${bridge.nextStep}.`;
    }
    if (bridge && Atomics.load(bridge.service, 1)) {
      recordPostgresPoolFailure(this.failure);
    }
    this.isOpen = false;
    this.isTransaction = false;
    bridge?.port.close();
    this.bridge = undefined;
    return this.failure;
  }

  private finishWrite(): void {
    if (this.pendingWrite) {
      this.pendingWrite = false;
      finishSqliteDatabaseWrite(sqlPublicationAnchor(this));
    }
  }

  private assertOpen(): void {
    if (this.failure) {
      throw this.failure;
    }
    if (!this.isOpen) {
      throw new Error("PostgreSQL connection is closed");
    }
  }

  private request(
    request: Extract<BridgeCommand, { operation: "recovery-generation" }>,
    outcomeUnknown?: boolean,
  ): string;
  private request(request: Extract<BridgeCommand, { operation: "release" }>): boolean;
  private request(
    request: Exclude<BridgeCommand, { operation: "recovery-generation" | "release" }>,
    outcomeUnknown?: boolean,
  ): PostgresResult;
  private request(
    request: BridgeCommand,
    outcomeUnknown = true,
  ): PostgresResult | string | boolean {
    if (this.mainThread && request.operation !== "close" && request.operation !== "release") {
      assertEngineStoreExecutionAllowed();
    }
    const postgres = request.operation === "connect" ? undefined : tracePostgresOperation();
    this.assertOpen();
    const bridge = this.bridge ?? this.connect();
    this.outcomeUnknown = outcomeUnknown && !this.admissionReadOnly;
    const id = ++bridge.requestId;
    if (id > 2_147_483_647) {
      throw this.loseConnection();
    }
    const readerTimeoutMs = this.bridgeParameters.readerTimeoutMs;
    const started = performance.now();
    const deadline =
      this.readerDeadline ??
      started +
        (this.maintenance
          ? POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS
          : (this.bridgeParameters.statementTimeoutMs ?? POSTGRES_STATEMENT_TIMEOUT_MS)) +
        30_000;
    const deadlineMs = deadline - started;
    if (deadlineMs <= 0) {
      throw this.loseConnection(
        Object.assign(new Error("PostgreSQL reader timed out"), { code: "ETIMEDOUT" }),
      );
    }
    const retainedIdle = bridge.inTransaction === false;
    const reconnectIfIdle =
      (this.idleCheckout !== undefined || retainedIdle) &&
      (request.operation === "query" || request.operation === "recovery-generation");
    const validateIfIdle =
      reconnectIfIdle &&
      (this.idleCheckout === "validate" ||
        (retainedIdle && Date.now() - this.lastResponseAt >= POSTGRES_IDLE_VALIDATION_MS));
    bridge.inTransaction = undefined;
    this.idleCheckout = undefined;
    if (postgres && request.operation === "query") {
      request.trace = {
        ...postgres.trace,
        store: this.traceStore,
        remaining: MAX_TRACED_STATEMENTS_PER_REQUEST - postgres.batch.statements.length,
      };
    }
    Atomics.store(bridge.control, 1, 0);
    bridge.port.postMessage(
      {
        ...request,
        ...(reconnectIfIdle ? { reconnectIfIdle } : {}),
        ...(validateIfIdle ? { validateIfIdle } : {}),
        id,
        deadlineMs,
        ...(!this.mainThread && readerTimeoutMs === undefined
          ? { busyServerGraceMs: POSTGRES_BUSY_SERVER_GRACE_MS }
          : {}),
      },
      [],
    );
    recordWorkerMessage("sqlite_request", "to_worker");
    for (
      let observed = Atomics.load(bridge.control, 0);
      observed !== id;
      observed = Atomics.load(bridge.control, 0)
    ) {
      if (Atomics.load(bridge.service, 1)) {
        throw this.loseConnection();
      }
      const remaining =
        deadline +
        (readerTimeoutMs === undefined ? Atomics.load(bridge.control, 1) : 0) -
        performance.now();
      if (remaining <= 0) {
        if (readerTimeoutMs === undefined) {
          Atomics.store(bridge.service, 1, 1);
          Atomics.notify(bridge.service, 1);
        }
        throw this.loseConnection(
          readerTimeoutMs === undefined
            ? undefined
            : Object.assign(new Error("PostgreSQL reader timed out"), { code: "ETIMEDOUT" }),
        );
      }
      Atomics.wait(bridge.control, 0, observed, Math.min(remaining, 50));
    }
    const reply: BridgeReply | undefined = receiveMessageOnPort(bridge.port)?.message;
    if (reply) {
      recordWorkerMessage("sqlite_reply", "from_worker");
    }
    if (!reply || reply.id !== id) {
      throw this.loseConnection();
    }
    if (postgres && reply.batch) {
      postgres.batch.statements.push(...reply.batch.statements);
      postgres.batch.dropped += reply.batch.dropped;
    }
    if ("error" in reply) {
      if (request.operation === "connect") {
        throw decodePostgresError(reply.error);
      }
      if (
        readerTimeoutMs !== undefined &&
        (reply.error.code === "ETIMEDOUT" || reply.error.code === "57014")
      ) {
        throw this.loseConnection(decodePostgresError(reply.error));
      }
      if (isPostgresConnectionError(reply.error.code)) {
        throw this.loseConnection();
      }
      if (request.operation === "query" && /^\s*COMMIT\b/i.test(request.sql)) {
        this.isTransaction = false;
        this.readOnlyTransaction = false;
        this.finishWrite();
      }
      if (this.bridgeParameters.requireWritable && reply.error.code === "25006") {
        this.retireWriter = true;
        if (!this.isTransaction) {
          bridge.port.close();
          this.bridge = undefined;
        }
      }
      throw decodePostgresError(reply.error);
    }
    this.lastResponseAt = Date.now();
    if ("reusable" in reply) {
      bridge.inTransaction = !reply.reusable;
      return reply.reusable;
    }
    bridge.inTransaction = "generation" in reply ? reply.inTransaction : reply.result.inTransaction;
    if (this.retireWriter && !bridge.inTransaction && request.operation !== "connect") {
      bridge.port.close();
      this.bridge = undefined;
    }
    return "generation" in reply ? reply.generation : reply.result;
  }

  query(sql: string, parameters: readonly SQLInputValue[] = [], readBigInts = false) {
    return observeDatabaseOperation("postgres", "statement", sql, () =>
      this.execute(preparePostgresQuery(sql), parameters, readBigInts),
    );
  }

  private execute(
    { sql, mutation: hintedMutation }: ReturnType<typeof preparePostgresQuery>,
    parameters: readonly SQLInputValue[],
    readBigInts: boolean,
  ) {
    validatePostgresBindings(parameters);
    const wasTransaction = this.isTransaction;
    if (/^\s*BEGIN\b/i.test(sql)) {
      this.isTransaction = true;
    }
    const result = this.request(
      { operation: "query", schema: this.schema, sql, parameters },
      !wasTransaction || /^\s*COMMIT\b/i.test(sql),
    );
    const wasReadOnlyTransaction = this.readOnlyTransaction;
    this.isTransaction = result.inTransaction;
    this.readOnlyTransaction =
      this.isTransaction &&
      (wasReadOnlyTransaction || /^\s*BEGIN\b[^;]*\bREAD\s+ONLY\b/i.test(sql));
    if (/^\s*COMMIT\s*;?\s*$/i.test(sql) && result.command !== "COMMIT") {
      this.finishWrite();
      throw new Error("PostgreSQL transaction rolled back instead of committing");
    }
    const mutation =
      result.mutation === "unscoped" || hintedMutation === "unscoped"
        ? "unscoped"
        : (result.mutation ?? hintedMutation);
    const mutated = mutation !== undefined;
    if (mutated) {
      if (wasReadOnlyTransaction || this.readOnlyTransaction) {
        throw new Error("PostgreSQL read snapshot cannot execute a mutation");
      }
      this.mutationRevision++;
      this.pendingWrite = true;
      beginSqliteDatabaseWrite(sqlPublicationAnchor(this), mutation === "unscoped");
    }
    if (!this.isTransaction && (mutated || wasTransaction)) {
      withSqlitePostCommitPublications(sqlPublicationAnchor(this), () => {
        this.finishWrite();
      });
    }
    this.outcomeUnknown = !this.isTransaction;
    return {
      rows: decodePostgresRows(result, readBigInts),
      rowCount: result.rowCount,
      columns: result.fields.map(({ name }) => ({ name })),
    };
  }

  exec(sql: string): void {
    this.query(sql);
  }

  prepare(sql: string): SqlStatement {
    this.assertOpen();
    const prepared = preparePostgresQuery(sql);
    let readBigInts = false;
    let columns: { name: string }[] = [];
    const execute = (parameters: SQLInputValue[]) => {
      const result = observeDatabaseOperation("postgres", "statement", sql, () =>
        this.execute(prepared, parameters, readBigInts),
      );
      columns = result.columns;
      return result;
    };
    return {
      get: (...parameters) => execute(parameters).rows[0],
      all: (...parameters) => execute(parameters).rows,
      iterate: (...parameters) => execute(parameters).rows[Symbol.iterator](),
      run: (...parameters) => ({ changes: execute(parameters).rowCount, lastInsertRowid: 0 }),
      columns: () => columns,
      setReadBigInts: (enabled) => {
        readBigInts = enabled;
      },
    };
  }

  releaseIdleTransport(): void {
    const bridge = this.bridge;
    if (!this.isOpen || !bridge || (!this.reuseKey && !dedicatedWriter) || this.isTransaction) {
      return;
    }
    let retained = false;
    try {
      if (bridge.inTransaction === false || this.request({ operation: "release" })) {
        if (this.reuseKey && !dedicatedWriter) {
          retainIdlePostgresBridge(this.reuseKey, bridge);
          retained = true;
        }
      } else {
        this.isOpen = false;
        this.finishWrite();
      }
    } finally {
      this.bridge = undefined;
      if (!retained) {
        bridge.port.close();
      }
    }
  }

  close(): void {
    if (!this.isOpen) {
      return;
    }
    try {
      if (this.reuseKey && !this.isTransaction) {
        this.releaseIdleTransport();
      } else if (this.bridge) {
        this.request({ operation: "close" });
      }
    } finally {
      this.finishWrite();
      this.isOpen = false;
      this.isTransaction = false;
      this.bridge?.port.close();
      this.bridge = undefined;
    }
  }
}
