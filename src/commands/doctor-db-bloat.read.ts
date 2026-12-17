import fs from "node:fs";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import type { SqlConnection } from "../infra/sql-connection.js";
import { SqliteSnapshotCleanupError } from "../infra/sqlite-lifecycle-errors.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { prepareSqliteReadOnlyLocation } from "../infra/sqlite-snapshot-source.js";
import { readRegisteredAgentDatabases } from "../state/openclaw-agent-db-registry-listing.js";
import { openOpenClawStateReadConnection } from "../state/openclaw-state-db-read-connection.js";
import {
  withArtifactPreservingStateReads,
  withOpenClawStateDatabaseReadSnapshot,
} from "../state/openclaw-state-db-readonly.js";
import { BLOAT_MIN_FILE_BYTES } from "./doctor-db-bloat.constants.js";

export type SqliteBloatStats = {
  fileBytes: number;
  freeBytes: number;
  incrementalAutoVacuum: boolean;
};

const SQLITE_HEADER_BYTES = 100;
const SQLITE_HEADER_MAGIC = [
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66, 0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
];

function isSqliteStoredPageSize(pageSize: number): boolean {
  if (pageSize === 1) {
    return true;
  }
  return pageSize >= 512 && pageSize <= 32768 && (pageSize & (pageSize - 1)) === 0;
}

function readWalSidecarBytes(pathname: string): number | null {
  try {
    return fs.statSync(`${pathname}-wal`, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    return null;
  }
}

async function readSqliteBloatStatsFromHeader(
  pathname: string,
  fileBytes: number,
): Promise<SqliteBloatStats | null> {
  let bytes: Uint8Array;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(pathname, "r");
    bytes = new Uint8Array(SQLITE_HEADER_BYTES);
    const { bytesRead } = await handle.read(bytes, 0, SQLITE_HEADER_BYTES, 0);
    if (bytesRead < SQLITE_HEADER_BYTES) {
      return null;
    }
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
  for (let index = 0; index < SQLITE_HEADER_MAGIC.length; index += 1) {
    if (bytes[index] !== SQLITE_HEADER_MAGIC[index]) {
      return null;
    }
  }
  const header = new DataView(bytes.buffer);
  const storedPageSize = header.getUint16(16, false);
  if (!isSqliteStoredPageSize(storedPageSize)) {
    return null;
  }
  const writeVersion = header.getUint8(18);
  const readVersion = header.getUint8(19);
  if ((writeVersion !== 1 && writeVersion !== 2) || (readVersion !== 1 && readVersion !== 2)) {
    return null;
  }
  if (writeVersion === 2 || readVersion === 2) {
    const walBytes = readWalSidecarBytes(pathname);
    if (walBytes === null || walBytes > 0) {
      return null;
    }
  }
  const pageSize = storedPageSize === 1 ? 65536 : storedPageSize;
  const freelistCount = header.getUint32(36, false);
  if (freelistCount > 0 && freelistCount * pageSize > fileBytes) {
    return null;
  }
  const largestRootBTreePage = header.getUint32(52, false);
  const incrementalVacuumFlag = header.getUint32(64, false);
  const autoVacuum = largestRootBTreePage === 0 ? 0 : incrementalVacuumFlag !== 0 ? 2 : 1;
  return {
    fileBytes,
    freeBytes: freelistCount * pageSize,
    incrementalAutoVacuum: autoVacuum === 2,
  };
}

async function readSqliteBloatStats(
  pathname: string,
  signal?: AbortSignal,
): Promise<SqliteBloatStats | null> {
  signal?.throwIfAborted();
  let fileBytes: number;
  try {
    fileBytes = fs.statSync(pathname, { throwIfNoEntry: false })?.size ?? 0;
  } catch {
    return null;
  }
  if (fileBytes < BLOAT_MIN_FILE_BYTES) {
    return null;
  }
  const headerStats = await readSqliteBloatStatsFromHeader(pathname, fileBytes);
  if (headerStats) {
    return headerStats;
  }
  let stats: SqliteBloatStats | null = null;
  let failure: { error: unknown } | undefined;
  let connection: ReturnType<typeof openOpenClawStateReadConnection> | undefined;
  let snapshot: Awaited<ReturnType<typeof prepareSqliteReadOnlyLocation>> | undefined;
  try {
    snapshot = await prepareSqliteReadOnlyLocation(pathname, {
      preserveSourceArtifacts: true,
      signal,
    });
    connection = openOpenClawStateReadConnection(pathname, snapshot.location);
    const db = connection.database.db;
    const pageSize = readPragmaNumber(db, "page_size") ?? 4096;
    const freelistCount = readPragmaNumber(db, "freelist_count") ?? 0;
    const autoVacuum = readPragmaNumber(db, "auto_vacuum") ?? 0;
    stats = {
      fileBytes,
      freeBytes: freelistCount * pageSize,
      incrementalAutoVacuum: autoVacuum === 2,
    };
  } catch (error) {
    if (error instanceof SqliteSnapshotCleanupError || signal?.aborted) {
      failure = { error: error instanceof SqliteSnapshotCleanupError ? error : signal?.reason };
    }
  }
  const closed = connection?.close() ?? true;
  if (!closed) {
    throw new SqliteSnapshotCleanupError("Doctor database size reader cleanup failed.");
  }
  if (snapshot && !(await snapshot.cleanupAsync())) {
    throw new SqliteSnapshotCleanupError("Doctor database size snapshot cleanup failed.");
  }
  if (failure) {
    throw failure.error;
  }
  return stats;
}

function readPragmaNumber(db: SqlConnection, pragma: string): number | null {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  return asFiniteNumber(row?.[pragma]) ?? null;
}

export async function readSqliteDatabaseBloat(params: {
  path: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}) {
  const signal = resolveSqliteInspectionSignal(params.signal);
  const results: Array<{ label: string; stats: SqliteBloatStats }> = [];
  const stateStats = await readSqliteBloatStats(params.path, signal);
  if (stateStats) {
    results.push({ label: "state DB", stats: stateStats });
  }
  const registered = await withArtifactPreservingStateReads(() =>
    withOpenClawStateDatabaseReadSnapshot(async () => readRegisteredAgentDatabases(params, false), {
      ...params,
      signal,
      preferLiveOwner: true,
    }),
  );
  for (const entry of registered) {
    const stats = await readSqliteBloatStats(entry.path, signal);
    if (stats) {
      results.push({ label: `agent DB (${entry.agentId})`, stats });
    }
  }
  return results;
}
