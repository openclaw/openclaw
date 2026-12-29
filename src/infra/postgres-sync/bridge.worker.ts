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
import { awaitWithinDeadline, scheduleAbsoluteDeadline } from "../../utils/absolute-deadline.js";
import { listDatabaseEngineStores } from "../database-engine/registry.js";
import type { PostgresStatementBatch } from "../diagnostic-process-types.js";
import { materializeErrorStack } from "../error-graph-internal.js";
import { APPLICATION_NAME_BYTES, createNamedPostgresClient } from "../postgres-application-name.js";
import type { PostgresPoolEndpoint } from "./pool-state.js";
import type { PostgresPoolSetup, PostgresPoolWorkerData } from "./pool.js";
import {
  POSTGRES_REPLY_GRACE_MS,
  postgresIdleSetupAllowanceMs,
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

function storeIdentity(namespace: string, label: string) {
  const match = /^([a-z_][a-z0-9_]{0,26})_([a-z-]+)_[0-9a-f]{16}$/u.exec(namespace);
  const prefix = label || match?.[1] || "openclaw";
  const family = match?.[2] && storeFamilies.has(match[2]) ? match[2] : "other";
  const suffix = `:${family}:${process.pid}`;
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

function attachConnection(data: BridgeWorkerData, clients: Set<() => void>) {
  const { port, signal, url, connectTimeoutMs, lockTimeoutMs, statementTimeoutMs } = data;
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
    clients.delete(close);
    port.close();
    void client?.end().catch(() => {});
  };
  clients.add(close);
  port.on("close", close);

  function send(reply: BridgeReply) {
    port.postMessage(reply);
    Atomics.store(control, 0, reply.id);
    Atomics.notify(control, 0);
  }

  function assertSetupTime(cutoffAt: number) {
    if (performance.now() >= cutoffAt) {
      throw new Error("PostgreSQL connection setup timed out");
    }
  }

  async function configureSchema(namespace: string, initial = false, cutoffAt = Infinity) {
    const identity = storeIdentity(namespace, startupName);
    const settings = {
      text:
        "SELECT set_config('search_path', $1, false), " +
        "CASE WHEN current_setting('application_name') = $2 " +
        "THEN set_config('application_name', $3, false) END AS generated_name, " +
        "pg_backend_pid() AS backend_pid" +
        (initial
          ? ", set_config('lock_timeout', $4, false), set_config('statement_timeout', $5, false), " +
            SERVER_KEEPALIVES
          : ""),
      values: [
        `"${namespace.replaceAll('"', '""')}"`,
        initial ? startupName : generatedName,
        identity.applicationName,
        ...(initial ? [`${lockTimeoutMs}ms`, `${statementTimeoutMs}ms`] : []),
      ],
      query_timeout: data.transportTimeoutMs,
    };
    const result = await client.query<{ generated_name: string | null; backend_pid: number }>(
      settings,
    );
    if (initial && data.readOnly) {
      assertSetupTime(cutoffAt);
      const readOnly = {
        text: "SET default_transaction_read_only = on",
        query_timeout: data.transportTimeoutMs,
      };
      await client.query(readOnly);
    }
    generatedName = result.rows[0]?.generated_name ?? null;
    backendPid = result.rows[0]?.backend_pid;
    schema = namespace;
    store = identity.family;
  }

  async function connect(namespace: string, cutoffAt = Infinity) {
    if (client) {
      assertSetupTime(cutoffAt);
      await client.end().catch(() => {});
      assertSetupTime(cutoffAt);
    }
    connectionError = undefined;
    backendPid = undefined;
    ({ client, startupName } = createNamedPostgresClient(pg.Client, {
      connectionString: url,
      connectionTimeoutMillis: connectTimeoutMs,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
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
    assertSetupTime(cutoffAt);
    await configureSchema(namespace, true, cutoffAt);
  }

  function useSchema(
    namespace: string,
    reconnectIfIdle: boolean,
    validateIfIdle: boolean,
    cutoffAt: number,
  ) {
    assertSetupTime(cutoffAt);
    if (connectionError) {
      if (!reconnectIfIdle || client.getTransactionStatus() !== "I") {
        throw connectionError;
      }
      return connect(namespace, cutoffAt);
    }
    const switching = schema !== namespace;
    if (!switching && !validateIfIdle) {
      return undefined;
    }
    if (client.getTransactionStatus() !== "I") {
      throw new Error("Cannot switch PostgreSQL schemas inside a transaction");
    }
    const validation = { text: "SELECT 1", query_timeout: data.transportTimeoutMs };
    const probe = switching ? configureSchema(namespace) : client.query(validation);
    return probe.catch(() => connect(namespace, cutoffAt));
  }

  type QueryRequest = Extract<BridgeRequest, { operation: "query" }>;

  async function query(request: QueryRequest, batch?: PostgresStatementBatch) {
    if (
      !data.readOnly ||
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
      return await submit(request, batch);
    } finally {
      if (ownTransaction && client.getTransactionStatus() !== "I") {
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
      if (batch.statements.length < trace.remaining) {
        batch.statements.push({
          operation: statementOperation(command),
          store: registeredStore ?? store,
          ...(namespace ? { namespace } : {}),
          startedAt: performance.timeOrigin + start,
          durationMs: end - start,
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

  async function isBackendWorking(pid: number, cutoffAt: number) {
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
      const { rows } = await probe.query<{ working: boolean }>(
        "SELECT state = 'active' AND wait_event_type IS DISTINCT FROM 'Client' AS working " +
          "FROM pg_stat_activity WHERE pid = $1",
        [pid],
      );
      answered = true;
      return rows[0]?.working === true;
    };
    try {
      const deadline = Math.min(
        performance.now() + data.transportTimeoutMs,
        cutoffAt + POSTGRES_REPLY_GRACE_MS / 2,
      );
      return (await awaitWithinDeadline(check, deadline, () => performance.now())) === true;
    } catch {
      return false;
    } finally {
      if (answered) {
        void probe.end().catch(() => {});
      } else {
        probe.connection.stream.destroy();
      }
    }
  }

  function armStatementCutoff(cutoffAt: number, graceMs = 0) {
    let grantedMs = 0;
    let active = true;
    const arm = () =>
      scheduleAbsoluteDeadline(
        cutoffAt + grantedMs,
        () => void expire(),
        () => performance.now(),
      );
    const expire = async () => {
      if (backendPid !== undefined && grantedMs < graceMs) {
        const working = await isBackendWorking(backendPid, cutoffAt + grantedMs);
        if (!active) {
          return;
        }
        if (working) {
          grantedMs = Math.min(grantedMs + BUSY_SERVER_EXTENSION_MS, graceMs);
          Atomics.store(control, 1, grantedMs);
          cancel = arm();
          return;
        }
      }
      await client.end().catch(() => {});
    };
    let cancel = arm();
    return () => {
      active = false;
      cancel();
    };
  }

  async function handleRequest(request: BridgeRequest) {
    let reply: BridgeReply;
    let batch: PostgresStatementBatch | undefined;
    let cancelCutoff: (() => void) | undefined;
    try {
      if (request.operation === "query" || request.operation === "recovery-generation") {
        const startedAt = performance.now();
        const statementWindow = request.deadlineMs - POSTGRES_REPLY_GRACE_MS;
        const setupWindow = request.reconnectIfIdle
          ? postgresIdleSetupAllowanceMs(data, statementWindow)
          : 0;
        const latest = request.workerCutoffAtMs ?? Infinity;
        const setupCutoffAt = Math.min(startedAt + (setupWindow || statementWindow), latest);
        const setup = useSchema(
          request.schema,
          request.reconnectIfIdle === true,
          request.validateIfIdle === true,
          setupCutoffAt,
        );
        if (setup) {
          cancelCutoff = scheduleAbsoluteDeadline(
            setupCutoffAt,
            () => void client.end().catch(() => {}),
            () => performance.now(),
          );
          await setup;
          cancelCutoff();
          assertSetupTime(setupCutoffAt);
        }
        const statementStart = setup && setupWindow ? performance.now() : startedAt;
        cancelCutoff = armStatementCutoff(
          Math.min(statementStart + statementWindow, latest),
          request.busyServerGraceMs,
        );
      }
      if (request.operation === "connect") {
        await connect(request.schema);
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
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      const reported =
        request.operation === "connect"
          ? new Error(
              `PostgreSQL connection failed: ${failure.message}. Check database.postgres.connection, network, and credentials.`,
            )
          : failure;
      if (request.operation === "connect") {
        reported.name = "PostgresConnectionError";
      }
      const details: PostgresErrorData = {
        name: reported.name,
        message: reported.message,
        stack: reported.stack,
      };
      if (
        request.operation === "connect" &&
        "code" in failure &&
        typeof failure.code === "string"
      ) {
        details.code = failure.code;
      }
      if (error instanceof pg.DatabaseError) {
        Object.assign(details, {
          code: error.code,
          detail: error.detail,
          constraint: error.constraint,
          column: error.column,
        });
      }
      reply = { id: request.id, error: details };
    }
    cancelCutoff?.();
    if (batch) {
      reply.batch = batch;
    }
    send(reply);
    if (
      request.operation === "close" ||
      (request.operation === "connect" && "error" in reply) ||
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
