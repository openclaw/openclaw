import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import type { Client, QueryResultRow } from "pg";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "../../state/openclaw-schema-versions.js";
import { racePromiseWithAbortSignal } from "../abort-signal.js";
import { POSTGRES_APPLICATION_NAME_IF_EMPTY } from "../postgres-application-name.js";
import { getPostgresPool } from "../postgres-sync/pool.js";
import { quoteSqliteIdentifier as quote } from "../sqlite-schema-sql.js";
import { POSTGRES_LOCK_TIMEOUT_MS, POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS } from "./policy.js";
import {
  readerLagSql,
  readerPlatformSql,
  writerReceiptSql,
  writerReceipt,
  assertReaderSource,
  type WriterReceipt,
  ReaderAdmissionError,
  readerCaughtUp,
  retryableReaderConnection,
  requiredReplayPosition,
  replayReceiptPending,
  publishWriterReceipt,
  failedReceiptCount,
  pendingWriterCheck,
  postgresReaderBlocked,
  markReceiptFailure,
} from "./postgres-reader.js";
import { listDatabaseEngineStores } from "./registry.js";
import { isValidSchemaMinReader } from "./schema-floor.js";
import type { DatabaseEngineInput } from "./types.js";
import { isPostgresWriterOperation } from "./writer-operation.js";

export class DatabasePortDataError extends Error {}

type ConnectionOptions = {
  connectionTimeoutMillis?: number;
  query_timeout?: number;
  signal?: AbortSignal;
  onSingleConnection?: () => void;
  deferControl?: boolean;
};
type ConnectionTask<T> = (client: Client, reserveControl: () => Promise<boolean>) => Promise<T>;

export class PostgresReaderRoleError extends DatabasePortDataError {
  constructor() {
    super(
      "PostgreSQL reader is not a standby or read-only Aurora replica. Check database.postgres.readConnection.",
    );
  }
}

function readerFailure(message: string, error: unknown) {
  const code = extractErrorCode(error);
  const cause =
    typeof code === "string" && /^(?:[A-Z0-9]{5}|E[A-Z_]{2,31})$/u.test(code)
      ? { code }
      : undefined;
  return new DatabasePortDataError(message, { cause });
}

export function withPostgresConnection<T>(
  input: NonNullable<DatabaseEngineInput>,
  run: ConnectionTask<T>,
  options?: ConnectionOptions,
): Promise<T> {
  if (!input.reader) {
    return withConnection(input.connection, run, options);
  }
  getPostgresPool();
  return withConnection(
    input.connection,
    async (client, reserveControl) => {
      const backend = (
        await client.query<{ aurora: number; pid: number }>(
          readerPlatformSql + ", pg_backend_pid() AS pid",
        )
      ).rows[0];
      if (!backend?.pid) {
        throw new Error("Cannot identify the PostgreSQL writer backend");
      }
      const aurora = backend.aurora === 1;
      const capture = async () =>
        publishWriterReceipt(
          writerReceipt((await client.query(writerReceiptSql(aurora))).rows[0], aurora),
        );
      await capture();
      try {
        return await run(client, reserveControl);
      } finally {
        try {
          await capture();
        } catch {
          markReceiptFailure(backend.pid);
        }
      }
    },
    options,
  );
}

export async function withPostgresReadConnection<T>(
  input: NonNullable<DatabaseEngineInput>,
  run: ConnectionTask<T>,
  options?: ConnectionOptions,
): Promise<T> {
  return isPostgresWriterOperation()
    ? withPostgresConnection(input, run, options)
    : withPostgresInspectionConnection(input, run, options);
}

export async function withPostgresInspectionConnection<T>(
  input: NonNullable<DatabaseEngineInput>,
  run: ConnectionTask<T>,
  options?: ConnectionOptions,
): Promise<T> {
  if (!input.reader) {
    return withPostgresConnection(input, run, options);
  }
  const { connection, timeoutMs, maxLagMs } = input.reader;
  if (!connection.trim()) {
    throw new Error(
      "PostgreSQL reader connection is missing. Check database.postgres.readConnection.",
    );
  }
  const deadline = performance.now() + timeoutMs;
  let admitted = false;
  const connect = () =>
    withConnection(
      connection,
      (client, reserveControl) => {
        admitted = true;
        return run(client, reserveControl);
      },
      {
        ...options,
        query_timeout:
          options?.query_timeout && options.query_timeout > 0
            ? options.query_timeout
            : POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS,
      },
      {
        deadline,
        reader: { timeoutMs, maxLagMs, writer: input.connection },
      },
    );
  try {
    return await connect().catch((error: unknown) => {
      options?.signal?.throwIfAborted();
      if (admitted || !retryableReaderConnection(error) || performance.now() >= deadline) {
        throw error;
      }
      return connect();
    });
  } catch (error) {
    options?.signal?.throwIfAborted();
    if (error instanceof PostgresReaderRoleError || error instanceof ReaderAdmissionError) {
      throw error;
    }
    if (!admitted) {
      throw readerFailure(
        "PostgreSQL reader connection or validation failed. Check database.postgres.readConnection.",
        error,
      );
    }
    const { DatabaseError } = await import("pg");
    if (
      error instanceof DatabaseError ||
      (error instanceof Error &&
        /^(?:Query read timeout|Connection terminated|Client has encountered a connection error)/i.test(
          error.message,
        ))
    ) {
      throw readerFailure(
        "PostgreSQL reader query failed. Check database.postgres.readConnection and reader availability.",
        error,
      );
    }
    throw error;
  }
}

function remainingAdmissionMs(deadline: number) {
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) {
    throw new Error("PostgreSQL reader admission timed out");
  }
  return remaining;
}

function setupQuery<Row extends QueryResultRow>(
  client: Client,
  deadline: number | undefined,
  text: string,
  values?: string[],
) {
  if (deadline === undefined) {
    return client.query<Row>(text, values);
  }
  const request = { text, values, query_timeout: remainingAdmissionMs(deadline) };
  return client.query<Row>(request);
}

async function admitReadConnection(
  client: Client,
  deadline: number,
  maxLagMs: number,
  writer?: string,
  signal?: AbortSignal,
) {
  const query = <Row extends QueryResultRow>(text: string, values?: string[]) =>
    setupQuery<Row>(client, deadline, text, values);
  await query(
    "SELECT set_config('application_name', 'openclaw:reader:maintenance', false), set_config('default_transaction_read_only', 'on', false), set_config('statement_timeout', $1, false)",
    [`${remainingAdmissionMs(deadline)}ms`],
  );
  const platform = await query<{ aurora: number }>(readerPlatformSql);
  let position = writer ? 0n : requiredReplayPosition();
  let source: WriterReceipt | undefined;
  let confirmCommitAge = platform.rows[0]?.aurora !== 1;
  const sql = `SELECT current_setting('transaction_read_only') AS read_only, status.* FROM (${readerLagSql(platform.rows[0]?.aurora === 1)}) AS status`;
  for (;;) {
    const { rows } = await query<{
      read_only: string;
      replica: number;
      position: string;
      lag_ms: number | null;
    }>(sql);
    if (rows.length !== 1 || rows[0]?.read_only !== "on" || rows[0].replica !== 1) {
      throw new PostgresReaderRoleError();
    }
    if (writer && !source) {
      const aurora = platform.rows[0]?.aurora === 1;
      const failures = failedReceiptCount();
      source = await withConnection(
        writer,
        async (primary) => {
          const check = pendingWriterCheck(failures);
          if (check && (await setupQuery(primary, deadline, check)).rows.length) {
            throw new ReaderAdmissionError(postgresReaderBlocked("replay-pending"));
          }
          const result = await setupQuery(
            primary,
            deadline,
            writerReceiptSql(aurora, !replayReceiptPending()),
          );
          return writerReceipt(result.rows[0], aurora);
        },
        { signal, deferControl: true },
        { deadline },
      );
      publishWriterReceipt(source, failures);
      position = requiredReplayPosition();
      const boundary = BigInt(source.position);
      if (position < boundary) {
        position = boundary;
      }
    }
    if (source) {
      assertReaderSource(rows[0], source);
    }
    if (readerCaughtUp(rows[0], position, deadline, maxLagMs, confirmCommitAge)) {
      return;
    }
    confirmCommitAge = false;
    await query("SELECT pg_catalog.pg_sleep(0.005)");
  }
}

async function withConnection<T>(
  connection: string,
  run: ConnectionTask<T>,
  options?: ConnectionOptions,
  admission?: {
    deadline: number;
    reader?: { timeoutMs: number; maxLagMs: number; writer: string };
  },
): Promise<T> {
  const { Client } = await import("pg");
  const { signal, onSingleConnection, deferControl, ...connectionOptions } = options ?? {};
  signal?.throwIfAborted();
  const { deadline, reader } = admission ?? {};
  if (deadline !== undefined) {
    const remaining = remainingAdmissionMs(deadline);
    const cap = connectionOptions.connectionTimeoutMillis;
    connectionOptions.connectionTimeoutMillis =
      cap && cap > 0 ? Math.min(cap, remaining) : remaining;
  }
  const applicationName = `openclaw:cli:${process.pid}`;
  const client = new Client({
    connectionString: connection,
    ...connectionOptions,
  });
  client.on("error", () => undefined);
  let control: Client | undefined;
  type Backend = { pid: number; started: string };
  let backend: Backend | undefined;
  let cancellation: Promise<unknown> | undefined;
  let closing: Promise<void> | undefined;
  let singleConnection = false;
  let disconnect: ReturnType<typeof setTimeout> | undefined;
  const close = () => (closing ??= client.end());
  const interrupt = async () => {
    if (!backend || !control) {
      return close();
    }
    const result = await control
      .query<{ cancelled: boolean }>(
        "SELECT pg_cancel_backend(pid) AS cancelled FROM pg_stat_activity WHERE pid = $1 AND backend_start = $2 AND datname = current_database() AND usename = session_user",
        [backend.pid, backend.started],
      )
      .catch(() => undefined);
    if (!result?.rows[0]?.cancelled) {
      return close();
    }
    client.once("drain", () => {
      void close().catch(() => {});
    });
  };
  const abort = () => {
    if (singleConnection) {
      disconnect = setTimeout(() => {
        void close().catch(() => {});
      }, 1500);
      return;
    }
    cancellation = interrupt().catch(() => undefined);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await racePromiseWithAbortSignal(() => client.connect(), signal);
    signal?.throwIfAborted();
    if (admission?.reader) {
      await admitReadConnection(
        client,
        admission.deadline,
        admission.reader.maxLagMs,
        admission.reader.writer,
        signal,
      );
    }
    const statementMs =
      reader && connectionOptions.query_timeout
        ? connectionOptions.query_timeout
        : POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS;
    let work: Backend | undefined;
    if (signal || onSingleConnection || deferControl) {
      const result = await setupQuery<Backend>(
        client,
        deadline,
        `SELECT pid, backend_start::text AS started, ${POSTGRES_APPLICATION_NAME_IF_EMPTY}, ` +
          "set_config('lock_timeout', $2, false), set_config('statement_timeout', $3, false) " +
          "FROM pg_stat_activity WHERE pid = pg_backend_pid()",
        [applicationName, `${POSTGRES_LOCK_TIMEOUT_MS}ms`, `${statementMs}ms`],
      );
      signal?.throwIfAborted();
      work = result.rows[0];
      if (!work) {
        throw new DatabasePortDataError("Cannot identify the PostgreSQL backend for cancellation.");
      }
    } else if (reader) {
      await setupQuery(client, deadline, "SELECT set_config('statement_timeout', $1, false)", [
        `${statementMs}ms`,
      ]);
    } else {
      await setupQuery(client, deadline, `SELECT ${POSTGRES_APPLICATION_NAME_IF_EMPTY}`, [
        applicationName,
      ]);
    }
    const reserveControl = async () => {
      if (!work || backend || singleConnection) {
        return Boolean(backend);
      }
      signal?.throwIfAborted();
      const controlDeadline =
        reader && (deferControl ? performance.now() + reader.timeoutMs : deadline);
      const controlMs =
        controlDeadline === undefined
          ? 3000
          : Math.min(3000, remainingAdmissionMs(controlDeadline));
      const probe = new Client({
        connectionString: connection,
        connectionTimeoutMillis: controlMs,
        query_timeout: controlMs,
      });
      probe.on("error", () => undefined);
      control = probe;
      try {
        await racePromiseWithAbortSignal(async () => {
          await probe.connect();
          signal?.throwIfAborted();
          if (reader && controlDeadline !== undefined) {
            await admitReadConnection(probe, controlDeadline, reader.maxLagMs);
          } else {
            await probe.query(`SELECT ${POSTGRES_APPLICATION_NAME_IF_EMPTY}`, [applicationName]);
          }
        }, signal);
        backend = work;
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof PostgresReaderRoleError || (!deferControl && !onSingleConnection)) {
          throw error;
        }
        await setupQuery(client, controlDeadline, "SET lock_timeout = '1s'");
        singleConnection = true;
        onSingleConnection?.();
      }
      signal?.throwIfAborted();
      return !singleConnection;
    };
    if (work && !deferControl) {
      await reserveControl();
    }
    if (deadline !== undefined) {
      remainingAdmissionMs(deadline);
    }
    const result = await run(client, reserveControl);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    clearTimeout(disconnect);
    await cancellation;
    await Promise.all([close(), control?.end()]);
  }
}

export async function assertDatabasePortNamespaceOwner(client: Client, namespace: string) {
  const owner = (
    await client.query(
      "SELECT nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owned FROM pg_namespace WHERE nspname = $1",
      [namespace],
    )
  ).rows[0];
  if (!owner?.owned) {
    throw new DatabasePortDataError(
      "observed missing namespace or different owner; required namespace owned by the configured role",
    );
  }
}

export async function readPostgresStoreMetadata(
  client: Client,
  anchor: { namespace: string; storeId: string },
): Promise<{ store: string; version: number; minReader: number }> {
  const rows = await client
    .query<{ store: string; store_id: string; version: string; min_reader?: string | null }>(
      `SELECT * FROM ${quote(anchor.namespace)}.openclaw_schema_meta`,
    )
    .then(
      (result) => result.rows,
      async () => {
        await assertDatabasePortNamespaceOwner(client, anchor.namespace);
        throw new DatabasePortDataError(
          "Cannot resolve PostgreSQL anchor family; use a compatible binary or restore its matched backup.",
        );
      },
    );
  const row = rows[0];
  if (rows.length !== 1 || !row || row.store_id !== anchor.storeId) {
    throw new DatabasePortDataError("PostgreSQL anchor does not match its store metadata");
  }
  const version = Number(row.version);
  if (!/^\d+$/u.test(row.version) || !Number.isSafeInteger(version)) {
    throw new DatabasePortDataError("PostgreSQL store metadata has an invalid schema version");
  }
  const minReader = Number(row.min_reader ?? row.version);
  if (
    !/^\d+$/u.test(row.min_reader ?? row.version) ||
    !isValidSchemaMinReader(version, minReader)
  ) {
    throw new DatabasePortDataError("PostgreSQL store metadata has an invalid minimum reader");
  }
  if (!listDatabaseEngineStores().some((store) => store.postgres && store.id === row.store)) {
    throw new DatabasePortDataError("Unknown PostgreSQL anchor family; use a compatible binary.");
  }
  const withdrawn = row.store === "state" && version === WITHDRAWN_STATE_SCHEMA_VERSION;
  return {
    store: row.store,
    version,
    minReader: withdrawn ? OPENCLAW_STATE_SCHEMA_VERSION : minReader,
  };
}

export function withPostgresStoreMetadata<T>(
  input: NonNullable<DatabaseEngineInput>,
  anchor: { namespace: string; storeId: string },
  run: (
    client: Client,
    metadata: { store: string; version: number; minReader: number },
  ) => Promise<T>,
): Promise<T> {
  return withPostgresReadConnection(input, async (client) =>
    run(client, await readPostgresStoreMetadata(client, anchor)),
  );
}
