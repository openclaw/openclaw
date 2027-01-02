import { getPostgresPhysicalFacts } from "../database-engine/physical-facts.js";
import { observePostgresReader } from "../database-engine/postgres-reader-status.js";
import {
  assessPostgresReader,
  postgresReaderBlocked,
  readerPlatformSql,
  readerCaughtUp,
  readerLagSql,
  ReaderAdmissionError,
  requiredReplayPosition,
} from "../database-engine/postgres-reader.js";
import type { PostgresReaderInput } from "../database-engine/types.js";
import type { PostgresSqlConnection } from "../sql-connection.js";
import { quoteSqliteIdentifier } from "../sqlite-schema-sql.js";
import { getPostgresPool } from "./pool.js";

type Row = Record<string, unknown>;
export type ReaderTarget = {
  input: PostgresReaderInput;
  store: string;
  version: number;
  database: string;
  cluster: string;
  timeline?: number;
  aurora: boolean;
  writer: PostgresSqlConnection;
  position: BigUint64Array;
};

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
export function captureReaderTarget(
  input: PostgresReaderInput,
  store: string,
  version: number,
  writer: PostgresSqlConnection,
): ReaderTarget {
  const aurora = writer.prepare(readerPlatformSql).get()?.aurora === 1;
  const row = writer.prepare(aurora ? auroraWriter : physicalWriter(true)).get();
  const buffer = getPostgresPool().replayPosition;
  if (
    !buffer ||
    !row ||
    typeof row.database !== "string" ||
    typeof row.cluster !== "string" ||
    typeof row.position !== "string" ||
    (!aurora && typeof row.timeline !== "number")
  ) {
    throw new Error("PostgreSQL writer cannot establish a replication position");
  }
  const target = {
    input,
    store,
    version,
    database: row.database,
    cluster: row.cluster,
    timeline: typeof row.timeline === "number" ? row.timeline : undefined,
    aurora,
    writer,
    position: new BigUint64Array(buffer),
  };
  publishPosition(target.position, BigInt(row.position));
  return target;
}

function publishPosition(position: BigUint64Array, next: bigint) {
  let previous = Atomics.load(position, 0);
  while (previous < next) {
    const current = Atomics.compareExchange(position, 0, previous, next);
    if (current === previous) {
      break;
    }
    previous = current;
  }
}

export function recordReaderWrite(target: ReaderTarget, control: (sql: string) => Row | undefined) {
  const row = control(target.aurora ? auroraWriter : physicalWriter(false));
  if (
    !row ||
    typeof row.position !== "string" ||
    row.cluster !== target.cluster ||
    row.database !== target.database ||
    row.timeline !== target.timeline
  ) {
    throw new Error("PostgreSQL writer replication identity changed");
  }
  publishPosition(target.position, BigInt(row.position));
}

export function waitForReader(
  reader: PostgresSqlConnection,
  aurora: boolean,
  position: bigint,
  deadline: number,
  target?: ReaderTarget,
) {
  const replay = reader.prepare(readerLagSql(aurora));
  for (;;) {
    const progress = replay.get();
    if (!progress || progress.replica !== 1) {
      throw new ReaderAdmissionError(postgresReaderBlocked("wrong-role"));
    }
    if (
      target &&
      (progress.database !== target.database ||
        progress.cluster !== target.cluster ||
        progress.timeline !== target.timeline)
    ) {
      throw new ReaderAdmissionError(postgresReaderBlocked("wrong-store"));
    }
    if (readerCaughtUp(progress, position, deadline)) {
      return progress;
    }
    reader.exec("SELECT pg_catalog.pg_sleep(0.005)");
  }
}

export function admitReaderSnapshot(
  target: ReaderTarget,
  namespace: string,
  storeId: string,
  reader: PostgresSqlConnection,
  deadline: number,
) {
  const progress = waitForReader(reader, target.aurora, requiredReplayPosition(), deadline, target);
  const identity = reader
    .prepare(
      `SELECT version::int AS version, store_id, ddl_hash, current_setting('transaction_read_only') AS read_only FROM ${quoteSqliteIdentifier(namespace)}.openclaw_schema_meta WHERE store = ?`,
    )
    .get(target.store);
  const status = assessPostgresReader(
    {
      database: target.database,
      store_id: storeId,
      version: target.version,
      ddl_hash: getPostgresPhysicalFacts(target.writer)?.schemaHash,
    },
    { ...progress, ...identity },
    target.input.maxLagMs,
  );
  if (status.routing !== "reader") {
    throw new ReaderAdmissionError(status);
  }
  observePostgresReader(status);
}
