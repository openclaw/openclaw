import type { Client } from "pg";
import { POSTGRES_APPLICATION_NAME_IF_EMPTY } from "../postgres-application-name.js";

export async function queryBackendWorking(probe: Client, pid: number, store: string) {
  const { rows } = await probe.query<{ working: boolean }>(
    `SELECT ${POSTGRES_APPLICATION_NAME_IF_EMPTY}, ` +
      "EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $2 " +
      "AND state = 'active' AND wait_event_type IS DISTINCT FROM 'Client') AS working",
    [`openclaw:${store}:${process.pid}`, pid],
  );
  return rows[0]?.working === true;
}
