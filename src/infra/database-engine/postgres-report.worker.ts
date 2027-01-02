import { PostgresSyncConnection } from "../postgres-sync/connection.js";
import { runPostgresReadSnapshotSync } from "../postgres-sync/transaction.js";
import type { PostgresSqlConnection } from "../sql-connection.js";
import { currentSqliteWorkerOperationAdmission } from "../sqlite-worker-operation-settlement.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";
import {
  assessPostgresReader,
  postgresReaderFallback,
  readerIdentitySql,
  readerLagSql,
  readerPlatformSql,
  type PostgresReaderStatus,
} from "./postgres-reader.js";
import type { DatabaseEngineInput } from "./types.js";

export function tryPostgresReport<T>(
  writer: PostgresSqlConnection,
  reader: NonNullable<NonNullable<DatabaseEngineInput>["reader"]>,
  read: (db: PostgresSqlConnection) => T,
): { status: PostgresReaderStatus; value?: T } {
  const facts = getPostgresPhysicalFacts(writer);
  if (!facts || facts.store !== "state") {
    return { status: postgresReaderFallback("wrong-store") };
  }
  if (!reader.connection) {
    return { status: postgresReaderFallback("unreachable") };
  }
  const started = performance.now();
  const identity = {
    database: facts.capabilities.database,
    store_id: facts.storeId,
    version: facts.version,
    ddl_hash: facts.schemaHash,
  };
  let replica: PostgresSyncConnection | undefined;
  try {
    replica = new PostgresSyncConnection(
      reader.connection,
      facts.namespace,
      writer.anchor,
      facts.storeId,
      {
        readOnly: true,
        reuse: true,
        readerTimeoutMs: reader.timeoutMs,
        statementTimeoutMs: reader.timeoutMs,
      },
    );
    const db = replica;
    const aurora = db.prepare(readerPlatformSql).get()?.aurora === 1;
    const position = db.prepare(readerLagSql(aurora)).get();
    return runPostgresReadSnapshotSync(db, () => {
      const store = db.prepare(readerIdentitySql(facts.namespace)).get();
      const status = assessPostgresReader(identity, { ...store, ...position }, reader.maxLagMs);
      if (status.routing !== "reader") {
        return { status };
      }
      const value = read(db);
      if (performance.now() - started + (status.lagMs ?? 0) > reader.maxLagMs) {
        return { status: postgresReaderFallback("lagging", status.lagMs) };
      }
      return { status, value };
    });
  } catch (error) {
    const scope = currentSqliteWorkerOperationAdmission.getStore();
    if (scope && (!scope.active || scope.owner.refusal)) {
      throw scope.owner.refusal ?? error;
    }
    return { status: postgresReaderFallback(replica?.isOpen ? "read-failed" : "unreachable") };
  } finally {
    replica?.close();
  }
}
