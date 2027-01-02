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
import { observePostgresReader } from "../database-engine/postgres-reader-status.js";
import {
  describeReplicaLag,
  hasAdmittedSource,
  markReceiptFailure,
  replayReceiptPending,
  postgresReaderBlocked,
  readerPlatformSql,
  ReaderAdmissionError,
  requiredReplayPosition,
  retryableReaderConnection,
} from "../database-engine/postgres-reader.js";
import type { PostgresOwnerLock, PostgresReaderInput } from "../database-engine/types.js";
import { isPostgresWriterOperation } from "../database-engine/writer-operation.js";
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
import {
  admitReaderSnapshot,
  admitWriterSource,
  acceptReplacementWriter,
  captureReaderTarget,
  recordReaderWrite,
  waitForReader,
  type ReaderTarget,
} from "./reader.js";
import {
  isCommittingPostgresReadSnapshot,
  matchesPostgresSnapshotInstance,
  runPostgresTransactionSync,
  snapshotReaderInstance,
} from "./transaction.js";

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
  private readerDeadline?: number;
  private reader?: ReaderTarget;
  private explicitReader?: { aurora: boolean; input: PostgresReaderInput; writerUrl: string };
  private snapshot?: PostgresSyncConnection;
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
      ownerLock?: PostgresOwnerLock;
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

  enableReader(input: PostgresReaderInput, store: string, version: number) {
    this.reader = captureReaderTarget(input, store, version, this);
  }

  private static connectReader(
    input: PostgresReaderInput,
    schema: string,
    anchor: DatabaseSync,
    storeId: string,
    reuse?: boolean,
  ) {
    const deadline = performance.now() + input.timeoutMs;
    const connect = (readerTimeoutMs: number, reuseBridge?: boolean) =>
      new PostgresSyncConnection(input.connection, schema, anchor, storeId, {
        readOnly: true,
        readerTimeoutMs,
        reuse: reuseBridge,
      });
    try {
      return connect(input.timeoutMs, reuse);
    } catch (error) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 1 || !retryableReaderConnection(error)) {
        throw error;
      }
      return connect(remaining, false);
    }
  }

  static openReader(
    input: PostgresReaderInput,
    schema: string,
    anchor: DatabaseSync,
    storeId: string,
    writerUrl: string,
    reuse?: boolean,
  ) {
    if (isPostgresWriterOperation()) {
      throw new Error("PostgreSQL reader cannot open during a writer operation");
    }
    let reader: PostgresSyncConnection | undefined;
    try {
      reader = PostgresSyncConnection.connectReader(input, schema, anchor, storeId, reuse);
      reader.confirmReaderSource(writerUrl);
      const aurora = reader.prepare(readerPlatformSql).get()?.aurora === 1;
      const position = requiredReplayPosition();
      const role = waitForReader(reader, aurora, position, reader.readerDeadline!, input.maxLagMs);
      const identity = reader.prepare("SELECT store_id FROM openclaw_schema_meta").all();
      if (identity.length !== 1 || identity[0]?.store_id !== storeId) {
        throw new ReaderAdmissionError(postgresReaderBlocked("wrong-store"));
      }
      observePostgresReader(describeReplicaLag(role.lag_ms, input.maxLagMs));
      reader.explicitReader = { aurora, input, writerUrl };
      reader.readerDeadline = undefined;
      return reader;
    } catch (error) {
      const status =
        error instanceof ReaderAdmissionError
          ? error.status
          : postgresReaderBlocked(
              reader?.isOpen
                ? replayReceiptPending()
                  ? "replay-pending"
                  : "read-failed"
                : "unreachable",
            );
      reader?.discardReader();
      observePostgresReader(status);
      throw new ReaderAdmissionError(status);
    }
  }

  get snapshotEndpoint(): "writer" | "reader" {
    return this.snapshot || this.explicitReader ? "reader" : "writer";
  }

  private pinReaderInstance(instance: string) {
    const deadline = this.readerDeadline!;
    const mismatch = () => new ReaderAdmissionError(postgresReaderBlocked("wrong-instance"));
    const matches = () => matchesPostgresSnapshotInstance(this, instance);
    if (matches()) {
      return;
    }
    let delay = 0;
    for (;;) {
      const bridge = this.bridge!;
      bridge.port.close();
      this.bridge = undefined;
      if (performance.now() + delay >= deadline) {
        throw mismatch();
      }
      if (delay > 0) {
        Atomics.wait(bridge.control, 0, Atomics.load(bridge.control, 0), delay);
      }
      delay = Math.min(100, delay * 2 + 5);
      try {
        this.connect();
        if (matches()) {
          return;
        }
      } catch (error) {
        if (
          performance.now() >= deadline ||
          (error instanceof Error && "code" in error && error.code === "ETIMEDOUT")
        ) {
          throw mismatch();
        }
        throw error;
      }
    }
  }

  private confirmReaderSource(writerUrl: string) {
    if (hasAdmittedSource() && !replayReceiptPending()) {
      return;
    }
    const remaining = Math.ceil((this.readerDeadline ?? 0) - performance.now());
    if (remaining <= 0) {
      throw new ReaderAdmissionError(postgresReaderBlocked("replay-pending"));
    }
    const primary = new PostgresSyncConnection(writerUrl, this.schema, this.anchor, this.storeId, {
      requireWritable: true,
      readerTimeoutMs: remaining,
    });
    primary.close();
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
      if (
        !this.reader &&
        this.bridgeParameters.requireWritable &&
        (this.bridgeParameters.readerTimeoutMs !== undefined || hasAdmittedSource())
      ) {
        admitWriterSource(this);
      }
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
      if (this.reader) {
        markReceiptFailure(this.bridge ? Atomics.load(this.bridge.control, 2) : 0);
        observePostgresReader(postgresReaderBlocked("replay-pending"));
      }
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
        (readerTimeoutMs ??
          (this.maintenance
            ? POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS
            : (this.bridgeParameters.statementTimeoutMs ?? POSTGRES_STATEMENT_TIMEOUT_MS)) +
            30_000);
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
    const postedAt = postgres && request.operation === "query" ? performance.now() : undefined;
    bridge.port.postMessage(
      {
        ...request,
        ...(reconnectIfIdle ? { reconnectIfIdle } : {}),
        ...(this.reader && (request.operation === "connect" || reconnectIfIdle)
          ? {
              writer: {
                database: this.reader.database,
                cluster: this.reader.cluster,
                timeline: this.reader.timeline,
                aurora: this.reader.aurora,
                storeId: this.storeId,
                position: Atomics.load(this.reader.position, 0).toString(),
              },
            }
          : {}),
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
    if (postgres && postedAt !== undefined && reply?.id === id) {
      const { batch } = postgres;
      batch.bridgeMs = (batch.bridgeMs ?? 0) + (performance.now() - postedAt);
      batch.roundTrips = (batch.roundTrips ?? 0) + 1;
      batch.statementMs = (batch.statementMs ?? 0) + (reply.batch?.statementMs ?? 0);
    }
    if (reply) {
      recordWorkerMessage("sqlite_reply", "from_worker");
    }
    if (!reply || reply.id !== id) {
      throw this.loseConnection();
    }
    if (reply.replacement && this.reader) {
      acceptReplacementWriter(this.reader, reply.replacement);
    }
    if (postgres && reply.batch) {
      postgres.batch.statements.push(...reply.batch.statements);
      postgres.batch.dropped += reply.batch.dropped;
    }
    if ("error" in reply) {
      if (request.operation === "connect") {
        throw decodePostgresError(reply.error);
      }
      if (reply.error.name === "PostgresWriterAdmissionError") {
        this.retireWriter = true;
        bridge.port.close();
        this.bridge = undefined;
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

  private prepareQuery(sql: string) {
    return preparePostgresQuery(sql, Boolean(this.reader || this.explicitReader));
  }

  query(sql: string, parameters: readonly SQLInputValue[] = [], readBigInts = false) {
    return observeDatabaseOperation("postgres", "statement", sql, () =>
      this.execute(this.prepareQuery(sql), parameters, readBigInts),
    );
  }

  private execute(
    prepared: ReturnType<typeof preparePostgresQuery>,
    parameters: readonly SQLInputValue[],
    readBigInts: boolean,
  ) {
    validatePostgresBindings(parameters);
    const writerOnly = (this.reader || this.explicitReader) && isPostgresWriterOperation();
    if (writerOnly && (this.explicitReader || this.snapshot)) {
      throw new Error("PostgreSQL writer operation cannot use an active reader snapshot");
    }
    const readerInstance = prepared.route === "snapshot" ? snapshotReaderInstance(this) : undefined;
    if (readerInstance && (writerOnly || !(this.reader || this.explicitReader))) {
      throw new ReaderAdmissionError(postgresReaderBlocked("wrong-instance"));
    }
    if (this.explicitReader && !this.isTransaction) {
      const state = this.explicitReader;
      this.explicitReader = undefined;
      this.readerDeadline = performance.now() + state.input.timeoutMs;
      try {
        if (readerInstance) {
          this.pinReaderInstance(readerInstance);
        }
        this.confirmReaderSource(state.writerUrl);
        const role = waitForReader(
          this,
          state.aurora,
          requiredReplayPosition(),
          this.readerDeadline,
          state.input.maxLagMs,
        );
        observePostgresReader(describeReplicaLag(role.lag_ms, state.input.maxLagMs));
      } catch (error) {
        const status =
          error instanceof ReaderAdmissionError
            ? error.status
            : postgresReaderBlocked(replayReceiptPending() ? "replay-pending" : "read-failed");
        observePostgresReader(status);
        throw new ReaderAdmissionError(status);
      } finally {
        this.readerDeadline = undefined;
        this.explicitReader = state;
      }
    }
    const { sql, mutation: hintedMutation, route } = prepared;
    if (
      this.admissionReadOnly &&
      route === "writer" &&
      !/^\s*(?:COMMIT|ROLLBACK(?: TO SAVEPOINT openclaw_tx_nested)?|(?:RELEASE )?SAVEPOINT openclaw_tx_nested|SET TRANSACTION SNAPSHOT '[0-9A-Fa-f-]+'|SET LOCAL statement_timeout = '\d+ms')\s*;?\s*$/iu.test(
        sql,
      )
    ) {
      throw new Error("PostgreSQL read snapshot cannot execute a writer operation");
    }
    if (
      this.snapshot ||
      (this.reader &&
        !writerOnly &&
        !this.isTransaction &&
        (route === "read" || route === "snapshot"))
    ) {
      return this.executeOnReader(prepared, parameters, readBigInts, readerInstance);
    }
    const wasTransaction = this.isTransaction;
    if (/^\s*BEGIN\b/i.test(sql)) {
      this.isTransaction = true;
    }
    const result = this.request(
      {
        operation: "query",
        schema: this.schema,
        sql,
        parameters,
        ...(this.admissionReadOnly && prepared.readBatch ? { readBatch: prepared.readBatch } : {}),
        ...(this.admissionReadOnly && route === "snapshot" ? { beginSnapshot: true } : {}),
      },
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
      if (this.reader && this.pendingWrite && result.command !== "ROLLBACK") {
        const target = this.reader;
        try {
          this.refreshReceipt(target);
        } catch {
          markReceiptFailure();
          observePostgresReader(postgresReaderBlocked("replay-pending"));
        }
      }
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

  private refreshReceipt(target: ReaderTarget) {
    recordReaderWrite(
      target,
      (sql) =>
        this.request({ operation: "query", schema: this.schema, sql, parameters: [] }, false)
          .rows[0],
    );
  }

  private executeOnReader(
    prepared: ReturnType<typeof preparePostgresQuery>,
    parameters: readonly SQLInputValue[],
    readBigInts: boolean,
    readerInstance?: string,
  ): {
    rows: ReturnType<typeof decodePostgresRows>;
    rowCount: number;
    columns: { name: string }[];
  } {
    this.assertOpen();
    const target = this.reader!;
    const { input } = target;
    let active = this.snapshot;
    if (!active) {
      try {
        active = PostgresSyncConnection.connectReader(
          input,
          this.schema,
          this.anchor,
          this.storeId,
          true,
        );
        active.traceStore = this.traceStore;
        if (readerInstance) {
          active.pinReaderInstance(readerInstance);
        }
        active.confirmReaderSource(this.bridgeParameters.url);
        admitReaderSnapshot(target, this.schema, this.storeId, active, active.readerDeadline!);
      } catch (cause) {
        const status =
          cause instanceof ReaderAdmissionError
            ? cause.status
            : postgresReaderBlocked(active?.isOpen ? "read-failed" : "unreachable");
        observePostgresReader(status);
        active?.discardReader();
        throw new ReaderAdmissionError(status);
      }
    }
    try {
      if (prepared.mutation) {
        throw new Error("PostgreSQL read snapshot cannot execute a mutation");
      }
      const result = active.execute(prepared, parameters, readBigInts);
      if (active.isTransaction) {
        active.readerDeadline = undefined;
        this.snapshot = active;
        this.isTransaction = true;
      } else {
        this.snapshot = undefined;
        this.isTransaction = false;
        active.close();
      }
      return result;
    } catch (error) {
      if (active !== this.snapshot || !active.isOpen) {
        active.discardReader();
        this.snapshot = undefined;
        this.isTransaction = false;
        if (
          !(
            error instanceof Error &&
            "code" in error &&
            typeof error.code === "string" &&
            !isPostgresConnectionError(error.code) &&
            error.code !== "ETIMEDOUT" &&
            error.code !== "57014"
          )
        ) {
          observePostgresReader(postgresReaderBlocked("read-failed"));
          throw new ReaderAdmissionError(postgresReaderBlocked("read-failed"));
        }
      }
      throw error;
    }
  }

  private discardReader() {
    this.bridge?.port.close();
    this.bridge = undefined;
    this.isOpen = false;
  }

  exec(sql: string): void {
    this.query(sql);
  }

  prepare(sql: string): SqlStatement {
    this.assertOpen();
    const prepared = this.prepareQuery(sql);
    let readBigInts = false;
    let columns: { name: string }[] = [];
    const execute = (parameters: SQLInputValue[]) => {
      const result = observeDatabaseOperation("postgres", "statement", sql, () =>
        this.execute(
          this.reader && !prepared.route ? preparePostgresQuery(sql, true) : prepared,
          parameters,
          readBigInts,
        ),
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
    this.snapshot?.discardReader();
    this.snapshot = undefined;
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
