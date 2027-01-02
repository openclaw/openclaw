import { getPostgresPhysicalFacts } from "../database-engine/physical-facts.js";
import { observePostgresReader } from "../database-engine/postgres-reader-status.js";
import {
  assessPostgresReader,
  postgresReaderBlocked,
  readerPlatformSql,
  writerReceiptSql,
  writerReceipt,
  assertReaderSource,
  checkReplicationSource,
  type WriterReceipt,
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

export function admitWriterSource(writer: PostgresSqlConnection) {
  const aurora = writer.prepare(readerPlatformSql).get()?.aurora === 1;
  const receipt = writerReceipt(writer.prepare(writerReceiptSql(aurora, true)).get(), aurora);
  const buffer = getPostgresPool().replayPosition;
  if (!buffer) {
    throw new Error("PostgreSQL writer is missing its replay position");
  }
  checkReplicationSource(receipt, true);
  const position = new BigUint64Array(buffer);
  publishPosition(position, BigInt(receipt.position));
  return {
    database: receipt.database,
    cluster: receipt.cluster,
    timeline: receipt.timeline,
    aurora,
    position,
  };
}

export function captureReaderTarget(
  input: PostgresReaderInput,
  store: string,
  version: number,
  writer: PostgresSqlConnection,
): ReaderTarget {
  return { ...admitWriterSource(writer), input, store, version, writer };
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

export function acceptReplacementWriter(target: ReaderTarget, receipt: WriterReceipt) {
  target.cluster = receipt.cluster;
  target.timeline = receipt.timeline;
  publishPosition(target.position, BigInt(receipt.position));
  Atomics.store(target.position, 1, 0n);
}

export function recordReaderWrite(target: ReaderTarget, control: (sql: string) => Row | undefined) {
  const row = writerReceipt(control(writerReceiptSql(target.aurora)), target.aurora);
  assertReaderSource(row, target);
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
    if (target) {
      assertReaderSource(progress, target);
    } else {
      checkReplicationSource(progress);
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
