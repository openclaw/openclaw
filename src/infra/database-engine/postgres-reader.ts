import { quoteSqliteIdentifier } from "../sqlite-schema-sql.js";

export type PostgresReaderStatus = {
  configured: true;
  reachable: boolean | null;
  lagMs: number | null;
  routing: "reader" | "writer";
  reason:
    | "available"
    | "unprobed"
    | "unreachable"
    | "wrong-role"
    | "wrong-store"
    | "unknown-lag"
    | "lagging"
    | "read-failed";
};

type Row = Record<string, unknown>;

export function postgresReaderFallback(
  reason: Exclude<PostgresReaderStatus["reason"], "available">,
  lagMs: number | null = null,
): PostgresReaderStatus {
  return {
    configured: true,
    reachable: reason === "unprobed" ? null : reason !== "unreachable",
    routing: "writer",
    reason,
    lagMs,
  };
}

export const readerPlatformSql =
  "SELECT (pg_catalog.to_regprocedure('pg_catalog.aurora_replica_status()') IS NOT NULL)::int AS aurora";

export function readerPositionSql(namespace: string, aurora: boolean) {
  const position = aurora
    ? "(session_id <> 'MASTER_SESSION_ID')::int AS replica, replica_lag_in_msec::float8 AS lag_ms"
    : "pg_is_in_recovery()::int AS replica, (extract(epoch FROM clock_timestamp() - pg_last_xact_replay_timestamp()) * 1000)::float8 AS lag_ms";
  return `SELECT current_setting('transaction_read_only') AS read_only, ${position}, current_database() AS database, store_id, version::int, ddl_hash
    FROM ${quoteSqliteIdentifier(namespace)}.openclaw_schema_meta
    ${aurora ? "CROSS JOIN pg_catalog.aurora_replica_status()" : ""} WHERE store = 'state'
    ${aurora ? "AND server_id = pg_catalog.aurora_db_instance_identifier()" : ""}`;
}

export function assessPostgresReader(
  writer: Row,
  row: Row | undefined,
  maxLagMs: number,
): PostgresReaderStatus {
  if (
    !row ||
    !writer.database ||
    !writer.ddl_hash ||
    row.database !== writer.database ||
    row.store_id !== writer.store_id ||
    row.version !== writer.version ||
    row.ddl_hash !== writer.ddl_hash
  ) {
    return postgresReaderFallback("wrong-store");
  }
  if (row.read_only !== "on" || row.replica !== 1) {
    return postgresReaderFallback("wrong-role");
  }
  const lag = row.lag_ms;
  if (typeof lag !== "number" || !Number.isFinite(lag) || lag < 0) {
    return postgresReaderFallback("unknown-lag");
  }
  const lagMs = Math.ceil(lag);
  return lagMs > maxLagMs
    ? postgresReaderFallback("lagging", lagMs)
    : { configured: true, reachable: true, routing: "reader", reason: "available", lagMs };
}
