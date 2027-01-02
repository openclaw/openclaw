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
  publishWriterReceipt,
  replayReceiptPending,
  failedReceiptCount,
  pendingWriterCheck,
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
  const failures = failedReceiptCount();
  const check = pendingWriterCheck(failures);
  const covered = check && writer.prepare(check).get() ? 0n : failures;
  const receipt = writerReceipt(
    writer.prepare(writerReceiptSql(aurora, !replayReceiptPending())).get(),
    aurora,
  );
  const buffer = getPostgresPool().replayPosition;
  if (!buffer) {
    throw new Error("PostgreSQL writer is missing its replay position");
  }
  publishWriterReceipt(receipt, covered);
  const position = new BigUint64Array(buffer);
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

export function acceptReplacementWriter(target: ReaderTarget, receipt: WriterReceipt) {
  assertReaderSource(receipt, target);
  publishWriterReceipt(receipt);
}

export function recordReaderWrite(target: ReaderTarget, control: (sql: string) => Row | undefined) {
  const row = writerReceipt(control(writerReceiptSql(target.aurora)), target.aurora);
  assertReaderSource(row, target);
  publishWriterReceipt(row);
}

export function waitForReader(
  reader: PostgresSqlConnection,
  aurora: boolean,
  position: bigint,
  deadline: number,
  maxLagMs: number,
  target?: ReaderTarget,
) {
  const replay = reader.prepare(readerLagSql(aurora));
  let confirmCommitAge = !aurora;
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
    if (readerCaughtUp(progress, position, deadline, maxLagMs, confirmCommitAge)) {
      return progress;
    }
    confirmCommitAge = false;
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
  const progress = waitForReader(
    reader,
    target.aurora,
    requiredReplayPosition(),
    deadline,
    target.input.maxLagMs,
    target,
  );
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
