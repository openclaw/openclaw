import type { Client } from "pg";
import {
  OPENCLAW_STATE_SCHEMA_VERSION,
  WITHDRAWN_STATE_SCHEMA_VERSION,
} from "../../state/openclaw-schema-versions.js";
import { racePromiseWithAbortSignal } from "../abort-signal.js";
import { POSTGRES_APPLICATION_NAME_IF_EMPTY } from "../postgres-application-name.js";
import { quoteSqliteIdentifier as quote } from "../sqlite-schema-sql.js";
import { POSTGRES_LOCK_TIMEOUT_MS, POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS } from "./policy.js";
import { listDatabaseEngineStores } from "./registry.js";
import { isValidSchemaMinReader } from "./schema-floor.js";
import type { DatabaseEngineInput } from "./types.js";

export class DatabasePortDataError extends Error {}

export async function withPostgresConnection<T>(
  input: NonNullable<DatabaseEngineInput>,
  run: (client: Client, reserveControl: () => Promise<boolean>) => Promise<T>,
  options?: {
    connectionTimeoutMillis?: number;
    query_timeout?: number;
    signal?: AbortSignal;
    onSingleConnection?: () => void;
    deferControl?: boolean;
  },
): Promise<T> {
  const { Client } = await import("pg");
  const { signal, onSingleConnection, deferControl, ...connectionOptions } = options ?? {};
  signal?.throwIfAborted();
  const applicationName = `openclaw:cli:${process.pid}`;
  const client = new Client({
    connectionString: input.connection,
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
    let work: Backend | undefined;
    if (signal || onSingleConnection || deferControl) {
      const result = await client.query<Backend>(
        `SELECT pid, backend_start::text AS started, ${POSTGRES_APPLICATION_NAME_IF_EMPTY}, ` +
          "set_config('lock_timeout', $2, false), set_config('statement_timeout', $3, false) " +
          "FROM pg_stat_activity WHERE pid = pg_backend_pid()",
        [
          applicationName,
          `${POSTGRES_LOCK_TIMEOUT_MS}ms`,
          `${POSTGRES_MAINTENANCE_STATEMENT_TIMEOUT_MS}ms`,
        ],
      );
      signal?.throwIfAborted();
      work = result.rows[0];
      if (!work) {
        throw new DatabasePortDataError("Cannot identify the PostgreSQL backend for cancellation.");
      }
    } else {
      await client.query(`SELECT ${POSTGRES_APPLICATION_NAME_IF_EMPTY}`, [applicationName]);
    }
    const reserveControl = async () => {
      if (!work || backend || singleConnection) {
        return Boolean(backend);
      }
      signal?.throwIfAborted();
      const probe = new Client({
        connectionString: input.connection,
        connectionTimeoutMillis: 3000,
        query_timeout: 3000,
      });
      probe.on("error", () => undefined);
      control = probe;
      try {
        await racePromiseWithAbortSignal(async () => {
          await probe.connect();
          signal?.throwIfAborted();
          await probe.query(`SELECT ${POSTGRES_APPLICATION_NAME_IF_EMPTY}`, [applicationName]);
        }, signal);
        backend = work;
      } catch (error) {
        signal?.throwIfAborted();
        if (!deferControl && !onSingleConnection) {
          throw error;
        }
        await client.query("SET lock_timeout = '1s'");
        singleConnection = true;
        onSingleConnection?.();
      }
      signal?.throwIfAborted();
      return !singleConnection;
    };
    if (work && !deferControl) {
      await reserveControl();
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
  return withPostgresConnection(input, async (client) =>
    run(client, await readPostgresStoreMetadata(client, anchor)),
  );
}
