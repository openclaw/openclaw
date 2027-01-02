import { createHash } from "node:crypto";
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
    | "wrong-instance"
    | "wrong-store"
    | "unknown-lag"
    | "lagging"
    | "lag-exceeded"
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

export function retryableReaderConnection(error: unknown) {
  if (!(error instanceof Error) || error instanceof ReaderAdmissionError) {
    return false;
  }
  if ("code" in error && typeof error.code === "string") {
    return /^(?:08[A-Z0-9]{3}|57P0[123]|ECONNREFUSED|ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN)$/u.test(
      error.code,
    );
  }
  return error.message === "Connection terminated unexpectedly";
}

export function failedReceiptCount() {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  return buffer ? Atomics.load(new BigUint64Array(buffer), 1) : 0n;
}

const firstBackend = 4;
const settledWrite = 0xffffffffn;

export function markReceiptFailure(backendPid?: number) {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  if (!buffer) {
    return;
  }
  const position = new BigUint64Array(buffer);
  const slot = firstBackend + Number(Atomics.add(position, 1, 1n));
  if (slot >= position.length) {
    if (!buffer.growable) {
      return;
    }
    const size = (slot + 1) * BigUint64Array.BYTES_PER_ELEMENT;
    if (size > buffer.maxByteLength) {
      return;
    }
    try {
      buffer.grow(size);
    } catch (error) {
      if (slot >= position.length) {
        throw error;
      }
    }
  }
  Atomics.store(position, slot, backendPid ? BigInt(backendPid) : settledWrite);
}

export function pendingWriterCheck(failures: bigint) {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  if (!buffer || failures === 0n) {
    return undefined;
  }
  const position = new BigUint64Array(buffer);
  const pids = new Set<bigint>();
  for (let n = Number(Atomics.load(position, 3)); n < Number(failures); n++) {
    const slot = firstBackend + n;
    const pid = slot < position.length ? Atomics.load(position, slot) : 0n;
    if (!pid) {
      return "SELECT 1 AS pending";
    }
    if (pid !== settledWrite) {
      pids.add(pid);
    }
  }
  if (pids.size) {
    return (
      "SELECT 1 AS pending FROM pg_catalog.pg_stat_activity WHERE pid IN (" +
      [...pids].join(",") +
      ") LIMIT 1"
    );
  }
  return undefined;
}

export function replayReceiptPending() {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  if (!buffer) {
    return false;
  }
  const position = new BigUint64Array(buffer);
  return Atomics.load(position, 1) > Atomics.load(position, 3);
}
export function requiredReplayPosition() {
  if (replayReceiptPending()) {
    throw new ReaderAdmissionError(postgresReaderBlocked("replay-pending"));
  }
  const buffer = postgresPoolState.endpoints?.replayPosition;
  return buffer ? Atomics.load(new BigUint64Array(buffer), 0) : 0n;
}

function physicalWriter(admission: boolean) {
  const position = admission
    ? "CASE WHEN current_setting('synchronous_commit') = 'off' THEN pg_catalog.pg_current_wal_insert_lsn() ELSE pg_catalog.pg_current_wal_flush_lsn() END"
    : "pg_catalog.pg_current_wal_insert_lsn()";
  return `SELECT current_database() AS database, (pg_catalog.pg_control_system()).system_identifier::text AS cluster,
  (pg_catalog.pg_control_checkpoint()).timeline_id::int AS timeline, (${position} - '0/0'::pg_lsn)::text AS position
  WHERE NOT pg_catalog.pg_is_in_recovery()`;
}
const auroraWriter = `SELECT current_database() AS database, server_id AS cluster, durable_lsn::text AS position
  FROM pg_catalog.aurora_replica_status() WHERE session_id = 'MASTER_SESSION_ID' AND server_id = pg_catalog.aurora_db_instance_identifier()`;

export function writerReceiptSql(aurora: boolean, admission = false) {
  return aurora ? auroraWriter : physicalWriter(admission);
}
export type WriterReceipt = {
  database: string;
  cluster: string;
  timeline?: number;
  position: string;
};
export function writerReceipt(row: Row | undefined, aurora: boolean): WriterReceipt {
  if (
    !row ||
    typeof row.database !== "string" ||
    typeof row.cluster !== "string" ||
    typeof row.position !== "string" ||
    !/^\d+$/u.test(row.position) ||
    (!aurora && typeof row.timeline !== "number")
  ) {
    throw new Error("PostgreSQL writer cannot establish a replication position");
  }
  return {
    database: row.database,
    cluster: row.cluster,
    timeline: typeof row.timeline === "number" ? row.timeline : undefined,
    position: row.position,
  };
}
export function hasAdmittedSource() {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  return buffer !== undefined && Atomics.load(new BigUint64Array(buffer), 2) !== 0n;
}

export function checkReplicationSource(row: Row, writer = false) {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  if (!buffer) {
    throw new ReaderAdmissionError(postgresReaderBlocked("wrong-store"));
  }
  const shared = new BigUint64Array(buffer);
  const key =
    createHash("sha256")
      .update(JSON.stringify([row.database, row.cluster, row.timeline]))
      .digest()
      .readBigUInt64BE() || 1n;
  const observed = writer ? Atomics.compareExchange(shared, 2, 0n, key) : Atomics.load(shared, 2);
  if (observed !== key && (!writer || observed !== 0n)) {
    throw new ReaderAdmissionError(postgresReaderBlocked("wrong-store"));
  }
}

function advance(position: BigUint64Array, index: 0 | 3, next: bigint) {
  let previous = Atomics.load(position, index);
  while (previous < next) {
    const current = Atomics.compareExchange(position, index, previous, next);
    if (current === previous) {
      break;
    }
    previous = current;
  }
}

export function publishWriterReceipt(receipt: WriterReceipt, sampledAfterFailures = 0n) {
  const buffer = postgresPoolState.endpoints?.replayPosition;
  if (!buffer) {
    return;
  }
  checkReplicationSource(receipt, true);
  const position = new BigUint64Array(buffer);
  const next = BigInt(receipt.position);
  advance(position, 0, next);
  if (sampledAfterFailures > 0n && next >= Atomics.load(position, 0)) {
    advance(position, 3, sampledAfterFailures);
  }
}

export function assertReaderSource(progress: Row, target: Omit<WriterReceipt, "position">) {
  if (
    progress.database !== target.database ||
    progress.cluster !== target.cluster ||
    progress.timeline !== target.timeline
  ) {
    throw new ReaderAdmissionError(postgresReaderBlocked("wrong-store"));
  }
}

export function readerLagSql(aurora: boolean) {
  return aurora
    ? `SELECT current_database() AS database, w.server_id AS cluster, r.current_read_lsn::text AS position, r.replica_lag_in_msec::float8 AS lag_ms,
  (r.session_id <> 'MASTER_SESSION_ID')::int AS replica FROM pg_catalog.aurora_replica_status() r CROSS JOIN pg_catalog.aurora_replica_status() w
  WHERE w.session_id = 'MASTER_SESSION_ID' AND r.server_id = pg_catalog.aurora_db_instance_identifier()`
    : `SELECT current_database() AS database, (pg_catalog.pg_control_system()).system_identifier::text AS cluster,
  (pg_catalog.pg_control_checkpoint()).timeline_id::int AS timeline, (pg_catalog.pg_last_wal_replay_lsn() - '0/0'::pg_lsn)::text AS position,
  CASE WHEN pg_catalog.pg_last_wal_receive_lsn() <= pg_catalog.pg_last_wal_replay_lsn() THEN 0
       ELSE EXTRACT(EPOCH FROM clock_timestamp() - pg_catalog.pg_last_xact_replay_timestamp()) * 1000
  END::float8 AS lag_ms,
  pg_catalog.pg_is_in_recovery()::int AS replica`;
}

export function readerCaughtUp(
  progress: Row,
  position: bigint,
  deadline: number,
  maxLagMs: number,
  confirmCommitAge = false,
) {
  const lag = progress.lag_ms;
  if (typeof lag === "number" && Number.isFinite(lag) && lag > maxLagMs) {
    if (confirmCommitAge && performance.now() + 15 < deadline) {
      return false;
    }
    throw new ReaderAdmissionError(postgresReaderBlocked("lag-exceeded", Math.ceil(lag)));
  }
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
