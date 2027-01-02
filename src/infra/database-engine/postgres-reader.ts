import { postgresPoolState } from "../postgres-sync/pool-state.js";

export type PostgresReaderStatus = {
  configured: true;
  reachable: boolean | null;
  lagMs: number | null;
  routing: "reader" | "blocked";
  reason:
    | "available"
    | "unprobed"
    | "unreachable"
    | "wrong-role"
    | "wrong-store"
    | "unknown-lag"
    | "lagging"
    | "replay-pending"
    | "read-failed";
};

type Row = Record<string, unknown>;

export function postgresReaderBlocked(
  reason: Exclude<PostgresReaderStatus["reason"], "available">,
  lagMs: number | null = null,
): PostgresReaderStatus {
  return {
    configured: true,
    reachable: reason === "unprobed" ? null : reason !== "unreachable",
    routing: "blocked",
    reason,
    lagMs,
  };
}

export const readerPlatformSql =
  "SELECT (pg_catalog.to_regprocedure('pg_catalog.aurora_replica_status()') IS NOT NULL)::int AS aurora";

export class ReaderAdmissionError extends Error {
  constructor(readonly status: PostgresReaderStatus) {
    super(
      `PostgreSQL reader blocked: ${status.reason}. Check database.postgres.readConnection and replication.`,
    );
  }
}

export function requiredReplayPosition() {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  if (!buffer) {
    return 0n;
  }
  const position = new BigUint64Array(buffer);
  if (Atomics.load(position, 1) !== 0n) {
    throw new ReaderAdmissionError(postgresReaderBlocked("replay-pending"));
  }
  return Atomics.load(position, 0);
}

export function readerLagSql(aurora: boolean) {
  return aurora
    ? `SELECT current_database() AS database, w.server_id AS cluster, r.current_read_lsn::text AS position, r.replica_lag_in_msec::float8 AS lag_ms,
  (r.session_id <> 'MASTER_SESSION_ID')::int AS replica FROM pg_catalog.aurora_replica_status() r CROSS JOIN pg_catalog.aurora_replica_status() w
  WHERE w.session_id = 'MASTER_SESSION_ID' AND r.server_id = pg_catalog.aurora_db_instance_identifier()`
    : `SELECT current_database() AS database, (pg_catalog.pg_control_system()).system_identifier::text AS cluster,
  (pg_catalog.pg_control_checkpoint()).timeline_id::int AS timeline, (pg_catalog.pg_last_wal_replay_lsn() - '0/0'::pg_lsn)::text AS position,
  (EXTRACT(EPOCH FROM clock_timestamp() - pg_catalog.pg_last_xact_replay_timestamp()) * 1000)::float8 AS lag_ms,
  pg_catalog.pg_is_in_recovery()::int AS replica`;
}

export function readerCaughtUp(progress: Row, position: bigint, deadline: number) {
  if (
    position === 0n ||
    (typeof progress.position === "string" && BigInt(progress.position) >= position)
  ) {
    return true;
  }
  if (performance.now() + 15 >= deadline) {
    throw new ReaderAdmissionError(
      postgresReaderBlocked("replay-pending", describeReplicaLag(progress.lag_ms, 0).lagMs),
    );
  }
  return false;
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
    return postgresReaderBlocked("wrong-store");
  }
  if (row.read_only !== "on" || row.replica !== 1) {
    return postgresReaderBlocked("wrong-role");
  }
  return describeReplicaLag(row.lag_ms, maxLagMs);
}

export function describeReplicaLag(lag: unknown, maxLagMs: number): PostgresReaderStatus {
  if (typeof lag !== "number" || !Number.isFinite(lag) || lag < 0) {
    return {
      configured: true,
      reachable: true,
      routing: "reader",
      reason: "unknown-lag",
      lagMs: null,
    };
  }
  const lagMs = Math.ceil(lag);
  return {
    configured: true,
    reachable: true,
    routing: "reader",
    reason: lagMs > maxLagMs ? "lagging" : "available",
    lagMs,
  };
}
