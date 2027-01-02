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

const identity = "current_database() AS database, store_id, version::int, ddl_hash";

export function writerPositionSql(namespace: string) {
  return `SELECT CASE WHEN pg_catalog.to_regprocedure('pg_catalog.aurora_replica_status()') IS NULL AND NOT pg_is_in_recovery()
    THEN pg_current_wal_lsn()::text END AS lsn, ${identity} FROM ${quoteSqliteIdentifier(namespace)}.openclaw_schema_meta WHERE store = 'state'`;
}

export function readerPositionQuery(namespace: string, writer: Row) {
  const aurora = writer.lsn === null;
  const position = aurora
    ? `(session_id <> 'MASTER_SESSION_ID')::int AS replica, 0 AS caught_up, replica_lag_in_msec::float8 AS lag_ms`
    : `pg_is_in_recovery()::int AS replica, (pg_last_wal_replay_lsn() >= $1::pg_lsn)::int AS caught_up,
       (extract(epoch FROM clock_timestamp() - pg_last_xact_replay_timestamp()) * 1000)::float8 AS lag_ms`;
  return {
    text: `SELECT current_setting('transaction_read_only') AS read_only, ${position}, ${identity} FROM ${quoteSqliteIdentifier(namespace)}.openclaw_schema_meta
      ${aurora ? "CROSS JOIN pg_catalog.aurora_replica_status()" : ""} WHERE store = 'state'
      ${aurora ? "AND server_id = pg_catalog.aurora_db_instance_identifier()" : ""}`,
    values: aurora ? [] : [String(writer.lsn)],
  };
}

export function assessPostgresReader(
  writer: Row,
  row: Row | undefined,
  maxLagMs: number,
): PostgresReaderStatus {
  if (
    !row ||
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
  const lag = row.caught_up === 1 && typeof writer.lsn === "string" ? 0 : row.lag_ms;
  if (typeof lag !== "number" || !Number.isFinite(lag) || lag < 0) {
    return postgresReaderFallback("unknown-lag");
  }
  const lagMs = Math.ceil(lag);
  return lagMs > maxLagMs
    ? postgresReaderFallback("lagging", lagMs)
    : { configured: true, reachable: true, routing: "reader", reason: "available", lagMs };
}
