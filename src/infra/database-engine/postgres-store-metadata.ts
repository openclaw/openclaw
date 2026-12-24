import type { Client } from "pg";
import { racePromiseWithAbortSignal } from "../abort-signal.js";
import { hasErrnoCode } from "../errno.js";
import { quoteSqliteIdentifier as quote } from "../sqlite-schema-sql.js";
import { POSTGRES_LOCK_TIMEOUT_MS, POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS } from "./policy.js";
import { listDatabaseEngineStores } from "./registry.js";
import { isValidSchemaMinReader } from "./schema-floor.js";
import type { DatabaseEngineInput } from "./types.js";

export class DatabasePortDataError extends Error {}

function isCancellationCapacityError(error: unknown) {
  if (hasErrnoCode(error, "53300")) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.message === "Query read timeout" ||
    (hasErrnoCode(error, "08P01") &&
      [
        "no more connections allowed (max_client_conn)",
        "client connections exceeded (max_db_client_connections)",
        "client connections exceeded (max_user_client_connections)",
      ].includes(error.message))
  );
}

export async function withPostgresConnection<T>(
  input: NonNullable<DatabaseEngineInput>,
  run: (client: Client) => Promise<T>,
  options?: {
    connectionTimeoutMillis?: number;
    query_timeout?: number;
    signal?: AbortSignal;
    allowSingleConnection?: boolean;
  },
): Promise<T> {
  const { Client } = await import("pg");
  const { signal, allowSingleConnection, ...connectionOptions } = options ?? {};
  signal?.throwIfAborted();
  const client = new Client({
    connectionString: input.connection,
    ...connectionOptions,
  });
  client.on("error", () => undefined);
  const control = signal
    ? new Client({
        connectionString: input.connection,
        connectionTimeoutMillis: 3000,
        query_timeout: 3000,
      })
    : undefined;
  control?.on("error", () => undefined);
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
    if (control && signal) {
      const result = await client.query<Backend>(
        "SELECT pid, backend_start::text AS started, set_config('lock_timeout', $1, false), set_config('statement_timeout', $2, false) FROM pg_stat_activity WHERE pid = pg_backend_pid()",
        [`${POSTGRES_LOCK_TIMEOUT_MS}ms`, `${POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS}ms`],
      );
      signal.throwIfAborted();
      const work = result.rows[0];
      if (!work) {
        throw new DatabasePortDataError("Cannot identify the PostgreSQL backend for cancellation.");
      }
      try {
        await racePromiseWithAbortSignal(async () => {
          await control.connect();
          signal.throwIfAborted();
          await control.query("SELECT 1");
        }, signal);
        backend = work;
      } catch (error) {
        signal.throwIfAborted();
        if (!allowSingleConnection || !isCancellationCapacityError(error)) {
          throw error;
        }
        await client.query("SET lock_timeout = '1s'");
        singleConnection = true;
      }
      signal.throwIfAborted();
    }
    const result = await run(client);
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
  return { store: row.store, version, minReader };
}

export function withPostgresStoreMetadata<T>(
  input: NonNullable<DatabaseEngineInput>,
  anchor: { namespace: string; storeId: string },
  run: (
    client: Client,
    metadata: { store: string; version: number; minReader: number },
  ) => Promise<T>,
): Promise<T> {
  return withPostgresConnection(input, async (client) =>
    run(client, await readPostgresStoreMetadata(client, anchor)),
  );
}
