import { Client } from "pg";
import { createNamedPostgresClient } from "../postgres-application-name.js";

export async function confirmTransactionWaits(
  connectionString: string,
  first: number,
  second: number,
) {
  const { client } = createNamedPostgresClient(Client, {
    connectionString,
    application_name: "openclaw:writer-lock-check",
    connectionTimeoutMillis: 500,
    query_timeout: 500,
    statement_timeout: 500,
  });
  client.on("error", () => {});
  try {
    await client.connect();
    const { rows } = await client.query<{ blocked: boolean }>(
      `SELECT count(DISTINCT l.pid) = 2 AS blocked
         FROM pg_catalog.pg_locks l
         JOIN pg_catalog.pg_stat_activity a USING (pid)
        WHERE l.pid IN ($1::int, $2::int)
          AND a.datname = current_database()
          AND a.state = 'active' AND a.wait_event_type = 'Lock' AND a.wait_event = 'transactionid'
          AND l.locktype = 'transactionid' AND NOT l.granted
          AND cardinality(pg_catalog.pg_blocking_pids(l.pid)) > 0`,
      [first, second],
    );
    return rows[0]?.blocked === true;
  } finally {
    await client.end();
  }
}
