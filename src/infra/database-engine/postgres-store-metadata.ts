import type { Client } from "pg";
import { quoteSqliteIdentifier as quote } from "../sqlite-schema-sql.js";
import { listDatabaseEngineStores } from "./registry.js";
import { isValidSchemaMinReader } from "./schema-floor.js";
import type { DatabaseEngineInput } from "./types.js";

export class DatabasePortDataError extends Error {}

export async function withPostgresConnection<T>(
  input: NonNullable<DatabaseEngineInput>,
  run: (client: Client) => Promise<T>,
  options?: { connectionTimeoutMillis?: number; query_timeout?: number; signal?: AbortSignal },
): Promise<T> {
  const { Client } = await import("pg");
  const { signal, ...connectionOptions } = options ?? {};
  signal?.throwIfAborted();
  const client = new Client({ connectionString: input.connection, ...connectionOptions });
  client.on("error", () => undefined);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= client.end());
  const abort = () => {
    void close().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    await client.connect();
    signal?.throwIfAborted();
    const result = await run(client);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    await close();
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
