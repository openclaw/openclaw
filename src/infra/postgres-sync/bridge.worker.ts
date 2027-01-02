import { createHash } from "node:crypto";
import { parentPort, workerData, type MessagePort } from "node:worker_threads";
import pg, { type QueryResult } from "pg";
import {
  fingerprintPostgresGeneration,
  inspectPostgresGeneration,
  lockPostgresGeneration,
} from "../../snapshot/postgres-generation.js";
import { agentPostgresRuntime } from "../../state/postgres-schema.generated/agent-runtime.js";
import { statePostgresRuntime } from "../../state/postgres-schema.generated/runtime.js";
import {
  writerReceipt,
  writerReceiptSql,
  type WriterReceipt,
} from "../database-engine/postgres-reader.js";
import { listDatabaseEngineStores } from "../database-engine/registry.js";
import type { PostgresStatementBatch } from "../diagnostic-process-types.js";
import { materializeErrorStack } from "../error-graph-internal.js";
import { APPLICATION_NAME_BYTES, createNamedPostgresClient } from "../postgres-application-name.js";
import { queryBackendWorking } from "./backend-activity.js";
import type { PostgresPoolEndpoint } from "./pool-state.js";
import type { PostgresPoolSetup, PostgresPoolWorkerData } from "./pool.js";
import {
  isPostgresConnectionError,
  type BridgeReply,
  type BridgeRequest,
  type BridgeWorkerData,
  type PostgresErrorData,
} from "./protocol.js";
import { traceStatementTargets } from "./statement-targets.js";

const { host: serviceHost, peers }: PostgresPoolWorkerData = workerData;
function watchPeer({ port, signal }: PostgresPoolEndpoint) {
  port.on("close", () => {
    const peer = new Int32Array(signal);
    Atomics.store(peer, 1, 1);
    Atomics.notify(peer, 1);
  });
}
peers.forEach(watchPeer);
parentPort?.on("message", (message: { watch: PostgresPoolEndpoint }) => watchPeer(message.watch));

function attachHost(host: MessagePort) {
  const clients = new Set<() => void>();
  host.on("message", (message: PostgresPoolSetup) => {
    if ("host" in message) {
      attachHost(message.host);
    } else {
      attachConnection(message.connection, clients);
    }
  });
  host.on("close", () => {
    for (const close of clients) {
      close();
    }
  });
}

const STATEMENT_LIMIT = 256;
const CACHED_PLAN_RESULT_CHANGED = "0A000";
const TRANSPORT_TIMEOUT_MS = 10_000;
const BUSY_SERVER_EXTENSION_MS = 30_000;
// Lets the server end sessions of a vanished Gateway in about 3 minutes. A server
// reports 0 for an option its platform cannot set and logs an error when asked to
// set it, so such options stay 0.
const SERVER_KEEPALIVES = (
  [
    ["tcp_keepalives_idle", 60],
    ["tcp_keepalives_interval", 30],
    ["tcp_keepalives_count", 4],
  ] as const
)
  .map(
    ([name, value]) =>
      `set_config('${name}', CASE current_setting('${name}') WHEN '0' THEN '0' ELSE '${value}' END, false)`,
  )
  .join(", ");

const storeFamilies = new Set<string>(
  listDatabaseEngineStores()
    .filter((item) => item.postgres)
    .map((item) => item.id),
);

function storeIdentity(namespace: string, label: string, reader: boolean) {
  const match = /^([a-z_][a-z0-9_]{0,26})_([a-z-]+)_[0-9a-f]{16}$/u.exec(namespace);
  const prefix = label || match?.[1] || "openclaw";
  const family = match?.[2] && storeFamilies.has(match[2]) ? match[2] : "other";
  const suffix = `:${family}${reader ? ":reader" : ""}:${process.pid}`;
  return {
    family,
    applicationName: prefix.slice(0, APPLICATION_NAME_BYTES - suffix.length) + suffix,
  };
}

let traceTables: Set<string> | undefined;

function statementCollection(target: string | undefined) {
  if (!target) {
    return undefined;
  }
  traceTables ??= new Set([
    "openclaw_schema_meta",
    "session_entries",
    ...agentPostgresRuntime.expectedCatalog.map((fact) => fact.table),
    ...statePostgresRuntime.expectedCatalog.map((fact) => fact.table),
  ]);
  return traceTables.has(target) ? target : undefined;
}

function statementOperation(command: string | undefined) {
  return command &&
    /^(?:SELECT|INSERT|UPDATE|DELETE|MERGE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|SET|SHOW|CREATE|ALTER|DROP|TRUNCATE|COPY|LOCK|CALL|DO|EXPLAIN|ANALYZE|VACUUM)$/u.test(
      command,
    )
    ? command
    : "OTHER";
}

type Submission = string | pg.QueryConfig<unknown[]>;
type SubmitQuery = (query: Submission) => Promise<QueryResult | QueryResult[]>;

function createStatementCache(client: pg.Client) {
  const submitQuery: SubmitQuery = (query) => client.query(query);
  // SAFETY: pinned pg 8.23.1 records each ParseComplete name here; the PostgreSQL test proves it.
  const { parsedStatements } = client.connection as typeof client.connection & {
    parsedStatements: Record<string, string>;
  };
  const names = new Map<string, string>();
  const stale = new Set<string>();

  async function deallocate(name: string) {
    await client.query(`DEALLOCATE "${name}"`);
    delete parsedStatements[name];
    stale.delete(name);
  }

  return {
    async query(
      sql: string,
      parameters: readonly unknown[],
      singleStatement = false,
      traceparent?: string,
      submit: SubmitQuery = submitQuery,
    ): Promise<QueryResult | QueryResult[]> {
      if (traceparent && /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/u.test(traceparent)) {
        const config = {
          text: `/*traceparent='${traceparent}'*/ ${sql}`,
          values: [...parameters],
          queryMode: singleStatement ? "extended" : undefined,
        };
        return submit(config);
      }
      if (parameters.length === 0 && !singleStatement) {
        return submit(sql);
      }
      let name = names.get(sql);
      if (name === undefined) {
        if (names.size >= STATEMENT_LIMIT) {
          const [victimSql, victim] = names.entries().next().value!;
          await deallocate(victim);
          names.delete(victimSql);
        }
        name = createHash("sha1").update(sql).digest("hex");
      } else {
        names.delete(sql);
      }
      names.set(sql, name);
      if (stale.has(name)) {
        await deallocate(name);
      }
      const reused = parsedStatements[name] !== undefined;
      const autocommit = client.getTransactionStatus() === "I";
      const config = { name, text: sql, values: [...parameters] };
      try {
        return await submit(config);
      } catch (error) {
        if (parsedStatements[name] === undefined) {
          names.delete(sql);
        }
        if (
          !reused ||
          !(error instanceof pg.DatabaseError) ||
          error.code !== CACHED_PLAN_RESULT_CHANGED
        ) {
          throw error;
        }
        stale.add(name);
        if (!autocommit) {
          throw error;
        }
        await deallocate(name);
        return submit(config);
      }
    },
    async reset() {
      if (names.size === 0) {
        return;
      }
      await client.query("DEALLOCATE ALL");
      names.clear();
      stale.clear();
      for (const name of Object.keys(parsedStatements)) {
        delete parsedStatements[name];
      }
    },
  };
}

class PostgresWriterReadOnlyError extends Error {
  override name = "PostgresWriterReadOnlyError";
  readonly code = "25006";
  constructor() {
    super(
      "PostgreSQL writer endpoint is read-only (25006). Check the failover state of database.postgres.connection.",
    );
  }
}

class PostgresWriterAdmissionError extends Error {
  override name = "PostgresWriterAdmissionError";
}

function attachConnection(data: BridgeWorkerData, clients: Set<() => void>) {
  const { port, signal, url, connectTimeoutMs, lockTimeoutMs, statementTimeoutMs } = data;
  const budgetMs = data.readerTimeoutMs;
  const readerTimeoutMs = data.readOnly ? budgetMs : undefined;
  const setupTimeoutMs = budgetMs ?? TRANSPORT_TIMEOUT_MS;
  let startupName = "";
  let schema = data.schema;
  let store = "other";
  let generatedName: string | null = null;
  let backendPid: number | undefined;
  const control = new Int32Array(signal);
  let client: pg.Client;
  let statements: ReturnType<typeof createStatementCache>;
  let connectionError: Error | undefined;
  const close = () => {
    if (!clients.delete(close)) {
      return;
    }
    port.close();
    if (budgetMs !== undefined) {
      client?.connection.stream.destroy();
    }
    void client?.end().catch(() => {});
  };
  clients.add(close);
  port.on("close", close);

  function send(reply: BridgeReply) {
    port.postMessage(reply);
    Atomics.store(control, 0, reply.id);
    Atomics.notify(control, 0);
  }

  async function configureSchema(namespace: string, initial = false) {
    const identity = storeIdentity(namespace, startupName, readerTimeoutMs !== undefined);
    const values: (string | number | null)[] = [
      `"${namespace.replaceAll('"', '""')}"`,
      initial ? (readerTimeoutMs === undefined ? startupName : null) : generatedName,
      identity.applicationName,
      ...(initial ? [`${lockTimeoutMs}ms`, `${readerTimeoutMs ?? statementTimeoutMs}ms`] : []),
    ];
    const lock = data.ownerLock;
    const custody = lock
      ? ` WHERE pg_catalog.current_database() = $${values.push(lock.database)}
          AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_locks l
              JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid AND a.datid = l.database
            WHERE a.datname = pg_catalog.current_database() AND l.locktype = 'advisory'
              AND l.mode = 'ExclusiveLock' AND l.granted AND l.objsubid = 1
              AND ((l.classid::bigint << 32) | l.objid::bigint) = $${values.push(lock.key)}::bigint
              AND a.pid = $${values.push(lock.pid)}::integer
              AND (EXTRACT(EPOCH FROM a.backend_start) * 1000000)::bigint = $${values.push(lock.backendStartMicros)}::bigint
          )`
      : "";
    const settings = {
      text:
        "SELECT set_config('search_path', $1, false), " +
        "CASE WHEN current_setting('application_name') = $2 " +
        (initial && readerTimeoutMs !== undefined ? "OR $2 IS NULL " : "") +
        "THEN set_config('application_name', $3, false) END AS generated_name, " +
        "pg_backend_pid() AS backend_pid" +
        (data.requireWritable
          ? ", pg_catalog.current_setting('transaction_read_only') AS transaction_read_only, pg_catalog.pg_is_in_recovery() AS in_recovery"
          : "") +
        (initial
          ? ", set_config('lock_timeout', $4, false), set_config('statement_timeout', $5, false), " +
            SERVER_KEEPALIVES
          : "") +
        custody,
      values,
      query_timeout: setupTimeoutMs,
    };
    const result = await client
      .query<{
        generated_name: string | null;
        backend_pid: number;
        transaction_read_only?: string;
        in_recovery?: boolean;
      }>(settings)
      .catch((error: unknown) => {
        if (lock && error instanceof pg.DatabaseError && !isPostgresConnectionError(error.code)) {
          throw new PostgresWriterAdmissionError(
            "Cannot verify the PostgreSQL installation owner lock",
            {
              cause: error,
            },
          );
        }
        throw error;
      });
    const row = result.rows[0];
    if (lock && !row) {
      throw new PostgresWriterAdmissionError(
        "PostgreSQL writer endpoint does not match the installation owner lock",
      );
    }
    if (
      data.requireWritable &&
      (row?.transaction_read_only !== "off" || row.in_recovery !== false)
    ) {
      throw new PostgresWriterReadOnlyError();
    }
    if (initial && data.readOnly) {
      const readOnly = {
        text: "SET default_transaction_read_only = on",
        query_timeout: setupTimeoutMs,
      };
      await client.query(readOnly);
      if (readerTimeoutMs !== undefined) {
        const effective = await client.query<{ transaction_read_only: string }>(
          "SHOW transaction_read_only",
        );
        if (effective.rows[0]?.transaction_read_only !== "on") {
          throw new Error("PostgreSQL reader session is not read-only");
        }
      }
    }
    generatedName = row?.generated_name ?? null;
    backendPid = row?.backend_pid;
    if (data.requireWritable) {
      if (!backendPid) {
        throw new PostgresWriterAdmissionError("Cannot identify the PostgreSQL writer backend");
      }
      Atomics.store(control, 2, backendPid);
    }
    schema = namespace;
    store = identity.family;
  }

  async function connect(namespace: string) {
    if (client) {
      await client.end().catch(() => {});
    }
    connectionError = undefined;
    backendPid = undefined;
    ({ client, startupName } = createNamedPostgresClient(pg.Client, {
      connectionString: url,
      connectionTimeoutMillis: budgetMs ?? connectTimeoutMs,
      ...(budgetMs === undefined ? {} : { query_timeout: budgetMs }),
      keepAlive: true,
      keepAliveInitialDelayMillis: TRANSPORT_TIMEOUT_MS,
      types: {
        getTypeParser: (oid, format) =>
          (oid === pg.types.builtins.JSON || oid === pg.types.builtins.JSONB) && format !== "binary"
            ? (value: string) => value
            : pg.types.getTypeParser(oid, format),
      },
    }));
    statements = createStatementCache(client);
    client.on("error", (error) => {
      materializeErrorStack(error);
      connectionError = error;
    });
    await client.connect();
    await configureSchema(namespace, true);
  }

  async function useSchema(namespace: string, reconnectIfIdle: boolean, validateIfIdle: boolean) {
    if (connectionError) {
      if (
        readerTimeoutMs !== undefined ||
        !reconnectIfIdle ||
        client.getTransactionStatus() !== "I"
      ) {
        throw connectionError;
      }
      await connect(namespace);
      return;
    }
    const switching = schema !== namespace;
    if (!switching && !validateIfIdle) {
      return;
    }
    if (client.getTransactionStatus() !== "I") {
      throw new Error("Cannot switch PostgreSQL schemas inside a transaction");
    }
    try {
      if (switching || data.ownerLock) {
        await configureSchema(namespace);
      } else {
        const validation = { text: "SELECT 1", query_timeout: setupTimeoutMs };
        await client.query(validation);
      }
    } catch (error) {
      if (
        readerTimeoutMs !== undefined ||
        error instanceof PostgresWriterAdmissionError ||
        (data.requireWritable && error instanceof pg.DatabaseError && error.code === "25006")
      ) {
        throw error;
      }
      await connect(namespace);
    }
  }

  type QueryRequest = Extract<BridgeRequest, { operation: "query" }>;

  async function query(request: QueryRequest, batch?: PostgresStatementBatch) {
    if (
      !data.readOnly ||
      (readerTimeoutMs !== undefined && request.beginSnapshot) ||
      /^SET TRANSACTION SNAPSHOT '[0-9A-Fa-f-]+'$/u.test(request.sql) ||
      /^\s*BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY\s*;?\s*$/i.test(request.sql) ||
      /^\s*(?:COMMIT|ROLLBACK(?: TO SAVEPOINT openclaw_tx_nested)?)\s*;?\s*$/i.test(request.sql)
    ) {
      return submit(request, batch);
    }
    const ownTransaction = client.getTransactionStatus() === "I";
    try {
      if (ownTransaction) {
        await client.query("BEGIN READ ONLY");
      }
      await client.query("SELECT 1");
      if (readerTimeoutMs !== undefined && request.readBatch && request.parameters.length === 0) {
        const results: QueryResult[] = [];
        for (const sql of request.readBatch) {
          const result = await submit({ ...request, sql }, batch);
          results.push(...(Array.isArray(result) ? result : [result]));
        }
        return results;
      }
      return await submit(request, batch);
    } finally {
      if (
        ownTransaction &&
        !(readerTimeoutMs !== undefined && connectionError) &&
        client.getTransactionStatus() !== "I"
      ) {
        await client.query("ROLLBACK");
      }
    }
  }

  function submit(request: QueryRequest, batch?: PostgresStatementBatch) {
    const { sql, parameters, trace } = request;
    return statements.query(
      sql,
      parameters,
      data.readOnly,
      trace?.comment ? trace.traceparent : undefined,
      batch && trace ? (config) => tracedQuery(config, request, trace, batch) : undefined,
    );
  }

  async function tracedQuery(
    config: Submission,
    request: QueryRequest,
    trace: NonNullable<QueryRequest["trace"]>,
    batch: PostgresStatementBatch,
  ) {
    const { sql, parameters } = request;
    const multi = !data.readOnly && parameters.length === 0 && sql.includes(";");
    const registeredStore = trace.store && storeFamilies.has(trace.store) ? trace.store : undefined;
    const namespace =
      registeredStore && /^[a-z_][a-z0-9_-]{0,62}$/u.test(schema) ? schema : undefined;
    const first = batch.statements.length;
    const targets = traceStatementTargets(sql, trace.remaining - first);
    const attachCollections = (count: number) => {
      if (targets?.count !== count) {
        return;
      }
      targets.entries.forEach((target, index) => {
        const timing = batch.statements[first + index];
        if (target && timing?.operation === target.operation) {
          const collection = statementCollection(target.table);
          if (collection) {
            timing.collection = collection;
          }
        }
      });
    };
    let start = performance.now();
    const record = (command: string | undefined, outcome: "ok" | "error") => {
      const end = performance.now();
      const durationMs = end - start;
      batch.statementMs = (batch.statementMs ?? 0) + durationMs;
      if (batch.statements.length < trace.remaining) {
        batch.statements.push({
          operation: statementOperation(command),
          store: registeredStore ?? store,
          backendPid,
          ...(namespace ? { namespace } : {}),
          startedAt: performance.timeOrigin + start,
          durationMs,
          outcome,
        });
      } else {
        batch.dropped++;
      }
      start = end;
    };
    let commandCompleted = false;
    const completed = ({ text }: { text: string }) => {
      commandCompleted = true;
      record(text.split(" ", 1)[0], "ok");
    };
    if (multi) {
      client.connection.on("commandComplete", completed);
    }
    try {
      const results = await client.query(config);
      if (!Array.isArray(results) && !commandCompleted) {
        record(results.command, "ok");
      }
      attachCollections(Array.isArray(results) ? results.length : 1);
      return results;
    } catch (error) {
      const single = targets?.count === 1 ? targets.firstOperation : undefined;
      record(
        commandCompleted ? undefined : (single ?? /^\s*([a-z]+)\b/iu.exec(sql)?.[1]?.toUpperCase()),
        "error",
      );
      if (!commandCompleted && single) {
        attachCollections(1);
      }
      throw error;
    } finally {
      if (multi) {
        client.connection.off("commandComplete", completed);
      }
    }
  }

  async function isBackendWorking(pid: number) {
    let probe: pg.Client;
    try {
      probe = new pg.Client({ connectionString: url });
    } catch {
      return false;
    }
    probe.on("error", () => {});
    let answered = false;
    const check = async () => {
      await probe.connect();
      const working = await queryBackendWorking(probe, pid, store);
      answered = true;
      return working;
    };
    let bound: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        check().catch(() => false),
        new Promise<false>((resolve) => {
          bound = setTimeout(() => resolve(false), TRANSPORT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(bound);
      if (answered) {
        void probe.end().catch(() => {});
      } else {
        probe.connection.stream.destroy();
      }
    }
  }

  async function verifyReplacement(expected: NonNullable<BridgeRequest["writer"]>) {
    try {
      const result = await client.query(
        `SELECT receipt.*, (SELECT store_id FROM openclaw_schema_meta) AS store_id FROM (${writerReceiptSql(expected.aurora)}) AS receipt`,
      );
      const row = result.rows[0];
      const receipt = writerReceipt(row, expected.aurora);
      if (
        row.store_id === expected.storeId &&
        receipt.database === expected.database &&
        receipt.cluster === expected.cluster &&
        receipt.timeline === expected.timeline &&
        BigInt(receipt.position) >= BigInt(expected.position)
      ) {
        return receipt;
      }
    } catch {
      throw new PostgresWriterAdmissionError("Cannot verify the replacement PostgreSQL writer");
    }
    throw new PostgresWriterAdmissionError(
      "PostgreSQL writer replacement does not match the admitted store or replay position",
    );
  }

  async function handleRequest(request: BridgeRequest) {
    let replacement: WriterReceipt | undefined;
    const before = client;
    const checkWriter = async () => {
      if (request.writer && (request.operation === "connect" || client !== before)) {
        replacement = await verifyReplacement(request.writer);
      }
    };
    let reply: BridgeReply;
    let batch: PostgresStatementBatch | undefined;
    let cutoff: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let readerTimeout: Error | undefined;
    if (budgetMs !== undefined) {
      cutoff = setTimeout(
        () => {
          readerTimeout = Object.assign(new Error("PostgreSQL reader request timed out"), {
            code: "ETIMEDOUT",
          });
          connectionError = readerTimeout;
          client?.connection.stream.destroy(readerTimeout);
        },
        Math.min(request.deadlineMs, budgetMs),
      );
    } else if (request.operation === "query" || request.operation === "recovery-generation") {
      const cutoffAt = performance.now() + request.deadlineMs - 20_000;
      let extendedMs = 0;
      const arm = () => {
        cutoff = setTimeout(
          () => void expire(),
          Math.max(0, cutoffAt + extendedMs - performance.now()),
        );
      };
      const expire = async () => {
        const pid = backendPid;
        if (
          pid !== undefined &&
          extendedMs < (request.busyServerGraceMs ?? 0) &&
          (await isBackendWorking(pid))
        ) {
          if (!settled) {
            extendedMs += BUSY_SERVER_EXTENSION_MS;
            Atomics.store(control, 1, extendedMs);
            arm();
          }
        } else if (!settled) {
          await client.end().catch(() => {});
        }
      };
      arm();
    }
    try {
      if (request.operation === "connect") {
        if (client && data.requireWritable && !connectionError) {
          try {
            await configureSchema(request.schema);
          } catch (error) {
            if (error instanceof PostgresWriterAdmissionError) {
              throw error;
            }
            await connect(request.schema);
          }
        } else {
          await connect(request.schema);
        }
        await checkWriter();
        reply = {
          id: request.id,
          result: { inTransaction: false, rows: [], rowCount: 0, fields: [] },
        };
      } else if (request.operation === "close") {
        await client.end();
        reply = {
          id: request.id,
          result: { inTransaction: false, rows: [], rowCount: 0, fields: [] },
        };
      } else if (request.operation === "release") {
        if (connectionError) {
          throw connectionError;
        }
        const reusable = client.getTransactionStatus() === "I";
        if (!reusable) {
          await client.end();
        }
        reply = { id: request.id, reusable };
      } else if (request.operation === "recovery-generation") {
        await useSchema(
          request.schema,
          request.reconnectIfIdle === true,
          request.validateIfIdle === true,
        );
        await checkWriter();
        if (request.lock) {
          await lockPostgresGeneration(client, schema);
        }
        const anchor = { namespace: schema, storeId: request.storeId };
        const generation = fingerprintPostgresGeneration(
          anchor,
          await inspectPostgresGeneration(client, anchor),
        );
        reply = {
          id: request.id,
          generation,
          inTransaction: client.getTransactionStatus() !== "I",
        };
      } else {
        await useSchema(
          request.schema,
          request.reconnectIfIdle === true,
          request.validateIfIdle === true,
        );
        await checkWriter();
        if (request.trace) {
          batch = { statements: [], dropped: 0 };
        }
        const results = await query(request, batch);
        const result: QueryResult = Array.isArray(results) ? results.at(-1)! : results;
        const commands = (Array.isArray(results) ? results : [results]).map(
          ({ command }) => command,
        );
        const mutation = commands.some((command) =>
          /^(?:CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE|COPY|CALL|DO|REFRESH)$/.test(
            command,
          ),
        )
          ? "unscoped"
          : commands.some((command) => /^(?:INSERT|UPDATE|DELETE|MERGE)$/.test(command))
            ? "scoped"
            : undefined;
        if (mutation === "unscoped") {
          await statements.reset();
        }
        reply = {
          id: request.id,
          result: {
            inTransaction: client.getTransactionStatus() !== "I",
            command: result.command,
            mutation,
            rows: result.rows,
            rowCount: result.rowCount ?? 0,
            fields: result.fields.map(({ name, dataTypeID }) => ({ name, dataTypeID })),
          },
        };
      }
      if (readerTimeout) {
        throw readerTimeout;
      }
    } catch (error) {
      const failure = readerTimeout ?? (error instanceof Error ? error : new Error(String(error)));
      const code = "code" in failure && typeof failure.code === "string" ? failure.code : undefined;
      let reported = failure;
      if (data.requireWritable && code === "25006") {
        reported = new PostgresWriterReadOnlyError();
      } else if (request.operation === "connect") {
        const setting = readerTimeoutMs === undefined ? "connection" : "readConnection";
        reported = new Error(
          `PostgreSQL connection failed: ${failure.message}. Check database.postgres.${setting}, network, and credentials.`,
        );
        reported.name = "PostgresConnectionError";
      }
      const details: PostgresErrorData = {
        name: reported.name,
        message: reported.message,
        stack: reported.stack,
      };
      if (
        request.operation === "connect" ||
        readerTimeout ||
        (data.requireWritable && code === "25006")
      ) {
        details.code = code;
      }
      if (!readerTimeout && error instanceof pg.DatabaseError) {
        Object.assign(details, {
          code: error.code,
          detail: error.detail,
          constraint: error.constraint,
          column: error.column,
        });
      }
      reply = { id: request.id, error: details };
    }
    settled = true;
    clearTimeout(cutoff);
    if (batch) {
      reply.batch = batch;
    }
    if (replacement) {
      reply.replacement = replacement;
    }
    send(reply);
    if (
      request.operation === "close" ||
      ("error" in reply &&
        (request.operation === "connect" || reply.error.name === "PostgresWriterAdmissionError")) ||
      readerTimeout ||
      (readerTimeoutMs !== undefined && "error" in reply && reply.error.code === "57014") ||
      ("reusable" in reply && !reply.reusable)
    ) {
      close();
    }
  }

  port.on("message", (request: BridgeRequest) => {
    void handleRequest(request);
  });
}
attachHost(serviceHost);
parentPort?.postMessage({ poolReady: true }, []);
