// Debug proxy state migration imports the shipped capture sidecar into shared SQLite state.
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import type { DB } from "../state/openclaw-state-db.generated.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { sha256Hex } from "./crypto-digest.js";
import { engineNullSafeEqual } from "./database-engine/scalar.js";
import { getNodeSqliteKysely, prepareSqliteQueryTakeFirstSync } from "./kysely-sync.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import { safeStatSync } from "./path-guards.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "./sqlite-number.js";

const DEBUG_PROXY_SQLITE_SIDECAR_SUFFIXES = ["", "-shm", "-wal", "-journal"] as const;

type LegacyDebugProxyCaptureDetection = {
  sourcePath: string;
  blobDir: string;
  hasLegacy: boolean;
};

type LegacyCaptureSessionRow = Pick<
  DB["capture_sessions"],
  "id" | "mode" | "source_scope" | "source_process" | "proxy_url"
> & {
  started_at: number | bigint;
  ended_at: number | bigint | null;
  blob_dir: string;
};

type LegacyCaptureEventRow = Omit<
  Pick<DB["capture_events"], (typeof CAPTURE_EVENT_COLUMNS)[number]>,
  "ts" | "status" | "close_code"
> & {
  ts: number | bigint;
  status: number | bigint | null;
  close_code: number | bigint | null;
};

const CAPTURE_EVENT_COLUMNS = [
  "session_id",
  "ts",
  "source_scope",
  "source_process",
  "protocol",
  "direction",
  "kind",
  "flow_id",
  "method",
  "host",
  "path",
  "status",
  "close_code",
  "content_type",
  "headers_json",
  "data_text",
  "data_blob_id",
  "data_sha256",
  "error_text",
  "meta_json",
] as const satisfies readonly (keyof DB["capture_events"])[];

class LegacyDebugProxyConflictError extends Error {
  constructor(
    readonly kind: "blob" | "session",
    readonly id: string,
  ) {
    super(`legacy debug proxy ${kind} conflicts with shared state: ${id}`);
  }
}

function resolveLegacyDebugProxyCapturePaths(stateDir: string): {
  sourcePath: string;
  blobDir: string;
} {
  const rootDir = path.join(stateDir, "debug-proxy");
  return {
    sourcePath: path.join(rootDir, "capture.sqlite"),
    blobDir: path.join(rootDir, "blobs"),
  };
}

function hasPendingSqliteArchive(sourcePath: string): boolean {
  return (
    !safeStatSync(sourcePath)?.isFile() &&
    safeStatSync(`${sourcePath}.migrated`)?.isFile() === true &&
    DEBUG_PROXY_SQLITE_SIDECAR_SUFFIXES.some(
      (suffix) => suffix !== "" && safeStatSync(`${sourcePath}${suffix}`)?.isFile(),
    )
  );
}

export function detectLegacyDebugProxyCaptureSidecar(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): LegacyDebugProxyCaptureDetection {
  const paths = resolveLegacyDebugProxyCapturePaths(stateDir);
  if (
    path.resolve(paths.sourcePath) ===
    path.resolve(resolveOpenClawStateSqlitePath({ ...env, OPENCLAW_STATE_DIR: stateDir }))
  ) {
    return { ...paths, hasLegacy: false };
  }
  const hasArchivedDatabase = safeStatSync(`${paths.sourcePath}.migrated`)?.isFile() === true;
  return {
    ...paths,
    hasLegacy:
      safeStatSync(paths.sourcePath)?.isFile() === true ||
      hasPendingSqliteArchive(paths.sourcePath) ||
      (hasArchivedDatabase && safeStatSync(paths.blobDir)?.isDirectory() === true),
  };
}

function listSqliteColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  return new Set(rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])));
}

function assertTableColumns(db: DatabaseSync, table: string, expected: readonly string[]): void {
  const columns = listSqliteColumns(db, table);
  const missing = expected.filter((column) => !columns.has(column));
  if (missing.length > 0) {
    throw new Error(`legacy ${table} table is missing ${missing.join(", ")}`);
  }
}

function normalizeSqliteInteger(value: number | bigint | null): number | null {
  return value === null ? null : sqliteNumber(value);
}

function withLegacyDebugProxyCapture<T>(
  params: { sourcePath: string },
  migrate: (source: DatabaseSync) => T,
): T {
  const db = openNodeSqliteDatabase(params.sourcePath, {
    readOnly: true,
  });
  try {
    assertTableColumns(db, "capture_sessions", [
      "id",
      "started_at",
      "ended_at",
      "mode",
      "source_scope",
      "source_process",
      "proxy_url",
      "db_path",
      "blob_dir",
    ]);
    assertTableColumns(db, "capture_events", CAPTURE_EVENT_COLUMNS);
    return migrate(db);
  } finally {
    db.close();
  }
}

type LegacyCaptureBlobRow = {
  blobId: string;
  contentType: string | null;
  sizeBytes: number;
  sha256: string;
  data: Buffer;
  createdAt: number;
};

type LegacyDebugProxyCapture = {
  sessions: Iterable<LegacyCaptureSessionRow>;
  events: Iterable<LegacyCaptureEventRow>;
  blobs: Iterable<LegacyCaptureBlobRow>;
  blobDirs: Set<string>;
  eventCounts: {
    get(identity: string): { seenCount: number; existingCount: number } | undefined;
    insert(identity: string, seenCount: number, existingCount: number): void;
    update(identity: string, seenCount: number): void;
    close(): void;
  };
  sessionCount: number;
  eventCount: number;
  blobCount: number;
};

function* readLegacyRows<T>(
  params: { sourcePath: string },
  sql: string,
  ...bindings: SQLInputValue[]
): Generator<T> {
  const db = openNodeSqliteDatabase(params.sourcePath, { readOnly: true });
  try {
    assertTableColumns(db, "capture_sessions", [
      "id",
      "started_at",
      "ended_at",
      "mode",
      "source_scope",
      "source_process",
      "proxy_url",
      "db_path",
      "blob_dir",
    ]);
    assertTableColumns(db, "capture_events", CAPTURE_EVENT_COLUMNS);
    for (const row of db.prepare(sql).iterate(...bindings)) {
      // SAFETY: Each internal caller pairs its SQL projection with the corresponding T.
      yield row as T;
    }
  } finally {
    db.close();
  }
}

function countLegacyRows(params: { sourcePath: string }, sql: string): number {
  return withLegacyDebugProxyCapture(params, (db) => {
    // SAFETY: The scalar query aliases its sole aggregate projection as count.
    const row = db.prepare(sql).get() as { count?: number | bigint } | undefined;
    return row?.count === undefined ? 0 : sqliteNumber(row.count);
  });
}

function readLegacyDebugProxyCapture(detected: {
  sourcePath: string;
  blobDir: string;
}): LegacyDebugProxyCapture {
  const sessionsSql = [
    "SELECT id, started_at, ended_at, mode, source_scope, source_process, proxy_url, blob_dir FROM capture_sessions",
    "UNION ALL",
    "SELECT event.session_id,",
    "(SELECT ts FROM capture_events WHERE session_id = event.session_id ORDER BY ts, id LIMIT 1),",
    "NULL, 'implicit',",
    "(SELECT source_scope FROM capture_events WHERE session_id = event.session_id ORDER BY ts, id LIMIT 1),",
    "(SELECT source_process FROM capture_events WHERE session_id = event.session_id ORDER BY ts, id LIMIT 1),",
    "NULL, ? FROM (SELECT DISTINCT session_id FROM capture_events) AS event",
    "WHERE NOT EXISTS (SELECT 1 FROM capture_sessions WHERE id = event.session_id)",
    "ORDER BY 2, 1",
  ].join(" ");
  const eventsSql =
    "SELECT " + CAPTURE_EVENT_COLUMNS.join(", ") + " FROM capture_events ORDER BY ts, id";
  const blobDirs = new Set<string>();
  const sessionCount = countLegacyRows(
    detected,
    "SELECT count(*) AS count FROM (SELECT id FROM capture_sessions UNION SELECT session_id FROM capture_events WHERE NOT EXISTS (SELECT 1 FROM capture_sessions WHERE id = session_id))",
  );
  const eventCount = countLegacyRows(detected, "SELECT count(*) AS count FROM capture_events");
  const blobCount = countLegacyRows(
    detected,
    "SELECT count(DISTINCT data_blob_id) AS count FROM capture_events WHERE data_blob_id IS NOT NULL",
  );
  const counterDb = openNodeSqliteDatabase(detected.sourcePath, { readOnly: true });
  try {
    assertTableColumns(counterDb, "capture_sessions", [
      "id",
      "started_at",
      "ended_at",
      "mode",
      "source_scope",
      "source_process",
      "proxy_url",
      "db_path",
      "blob_dir",
    ]);
    assertTableColumns(counterDb, "capture_events", CAPTURE_EVENT_COLUMNS);
    counterDb.exec("PRAGMA temp_store = FILE");
    counterDb.exec(
      [
        "CREATE TEMP TABLE legacy_debug_proxy_event_counts (",
        "identity TEXT PRIMARY KEY,",
        "seen_count INTEGER NOT NULL,",
        "existing_count INTEGER NOT NULL",
        ")",
      ].join(" "),
    );
  } catch (error) {
    counterDb.close();
    throw error;
  }
  function* blobs(): Generator<LegacyCaptureBlobRow> {
    // SAFETY: The ordered query projects these exact four named columns.
    const references = counterDb
      .prepare(
        "SELECT event.data_blob_id AS blob_id, event.ts, event.content_type, session.blob_dir " +
          "FROM capture_events AS event " +
          "LEFT JOIN capture_sessions AS session ON session.id = event.session_id " +
          "WHERE event.data_blob_id IS NOT NULL " +
          "ORDER BY event.data_blob_id, event.ts, event.id",
      )
      .iterate() as Iterable<{
      blob_id: string;
      ts: number | bigint;
      content_type: string | null;
      blob_dir: string | null;
    }>;
    let activeBlobId: string | undefined;
    let candidateBlobPath: string | undefined;
    let contentType: string | null = null;
    let createdAt = Number.POSITIVE_INFINITY;
    function* finishBlob(): Generator<LegacyCaptureBlobRow> {
      if (activeBlobId === undefined) {
        return;
      }
      const blobPath = candidateBlobPath ?? path.join(detected.blobDir, activeBlobId + ".bin.gz");
      const data = fs.readFileSync(blobPath);
      const raw = gunzipSync(data);
      const sha256 = sha256Hex(raw);
      if (sha256.slice(0, 24) !== activeBlobId) {
        throw new Error("legacy debug proxy blob hash mismatch: " + blobPath);
      }
      blobDirs.add(path.dirname(blobPath));
      yield {
        blobId: activeBlobId,
        contentType,
        sizeBytes: raw.byteLength,
        sha256,
        data,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
      };
    }
    for (const row of references) {
      if (activeBlobId !== row.blob_id) {
        if (activeBlobId !== undefined) {
          yield* finishBlob();
        }
        activeBlobId = row.blob_id;
        candidateBlobPath = undefined;
        contentType = null;
        createdAt = Number.POSITIVE_INFINITY;
      }
      if (!candidateBlobPath) {
        const candidate = path.join(row.blob_dir ?? detected.blobDir, row.blob_id + ".bin.gz");
        if (safeStatSync(candidate)?.isFile()) {
          candidateBlobPath = candidate;
        }
      }
      if (!contentType && row.content_type) {
        contentType = row.content_type;
      }
      createdAt = Math.min(createdAt, normalizeSqliteInteger(row.ts) ?? 0);
    }
    if (activeBlobId !== undefined) {
      yield* finishBlob();
    }
  }
  const selectEventCounts = counterDb.prepare(
    "SELECT seen_count AS seenCount, existing_count AS existingCount FROM legacy_debug_proxy_event_counts WHERE identity = ?",
  );
  const insertEventCounts = counterDb.prepare(
    "INSERT INTO legacy_debug_proxy_event_counts (identity, seen_count, existing_count) VALUES (?, ?, ?)",
  );
  const updateEventCounts = counterDb.prepare(
    "UPDATE legacy_debug_proxy_event_counts SET seen_count = ? WHERE identity = ?",
  );
  return {
    sessions: readLegacyRows<LegacyCaptureSessionRow>(
      { sourcePath: detected.sourcePath },
      sessionsSql,
      detected.blobDir,
    ),
    events: readLegacyRows<LegacyCaptureEventRow>({ sourcePath: detected.sourcePath }, eventsSql),
    blobs: blobs(),
    blobDirs,
    eventCounts: {
      get(identity) {
        // SAFETY: SELECT aliases the two INTEGER counters to these property names.
        return selectEventCounts.get(identity) as
          | { seenCount: number; existingCount: number }
          | undefined;
      },
      insert(identity, seenCount, existingCount) {
        insertEventCounts.run(identity, seenCount, existingCount);
      },
      update(identity, seenCount) {
        updateEventCounts.run(seenCount, identity);
      },
      close() {
        if (counterDb.isOpen) {
          try {
            counterDb.exec("DROP TABLE legacy_debug_proxy_event_counts");
          } finally {
            counterDb.close();
          }
        }
      },
    },
    sessionCount,
    eventCount,
    blobCount,
  };
}

function eventValues(event: LegacyCaptureEventRow): SQLInputValue[] {
  return CAPTURE_EVENT_COLUMNS.map((column) =>
    column === "ts" || column === "status" || column === "close_code"
      ? normalizeSqliteInteger(event[column])
      : event[column],
  );
}

function archiveLegacyDebugProxySqlite(params: {
  sourcePath: string;
  changes: string[];
  warnings: string[];
}): void {
  const existingSources = DEBUG_PROXY_SQLITE_SIDECAR_SUFFIXES.map(
    (suffix) => `${params.sourcePath}${suffix}`,
  ).filter((candidate) => safeStatSync(candidate)?.isFile());
  if (existingSources.length === 0) {
    return;
  }
  const resolutions: Array<{ sourcePath: string; targetPath: string; removed: boolean }> = [];
  for (const sourcePath of existingSources) {
    let archivedPath = `${sourcePath}.migrated`;
    try {
      if (safeStatSync(archivedPath)?.isFile()) {
        if (fs.readFileSync(sourcePath).equals(fs.readFileSync(archivedPath))) {
          fs.rmSync(sourcePath, { force: true });
          resolutions.push({ sourcePath, targetPath: archivedPath, removed: true });
          continue;
        }
        let index = 2;
        while (fs.existsSync(`${sourcePath}.migrated.${index}`)) {
          index++;
        }
        archivedPath = `${sourcePath}.migrated.${index}`;
      }
      fs.renameSync(sourcePath, archivedPath);
      resolutions.push({ sourcePath, targetPath: archivedPath, removed: false });
    } catch (err) {
      params.warnings.push(
        `Failed archiving debug proxy capture sidecar ${sourcePath}: ${String(err)}`,
      );
      return;
    }
  }
  if (
    resolutions.every(
      (resolution) =>
        !resolution.removed && resolution.targetPath === `${resolution.sourcePath}.migrated`,
    )
  ) {
    params.changes.push(
      `Archived debug proxy capture sidecar legacy source → ${params.sourcePath}.migrated`,
    );
    return;
  }
  for (const resolution of resolutions) {
    params.changes.push(
      resolution.removed
        ? `Removed already-archived debug proxy capture sidecar legacy source ${resolution.sourcePath}`
        : `Archived debug proxy capture sidecar legacy source → ${resolution.targetPath}`,
    );
  }
}

function archiveLegacyDebugProxyBlobs(params: {
  blobDir: string;
  changes: string[];
  warnings: string[];
}): void {
  if (!safeStatSync(params.blobDir)?.isDirectory()) {
    return;
  }
  const archivePath = `${params.blobDir}.migrated`;
  try {
    let targetPath = archivePath;
    if (safeStatSync(archivePath)?.isDirectory()) {
      let index = 2;
      while (fs.existsSync(`${params.blobDir}.migrated.${index}`)) {
        index++;
      }
      targetPath = `${params.blobDir}.migrated.${index}`;
    }
    fs.renameSync(params.blobDir, targetPath);
    params.changes.push(`Archived debug proxy capture blobs → ${targetPath}`);
  } catch (err) {
    params.warnings.push(
      `Failed archiving debug proxy capture blobs ${params.blobDir}: ${String(err)}`,
    );
  }
}

export function migrateLegacyDebugProxyCaptureSidecar(params: {
  stateDir: string;
  detected?: LegacyDebugProxyCaptureDetection;
}): { changes: string[]; warnings: string[] } {
  const detected = params.detected ?? detectLegacyDebugProxyCaptureSidecar(params.stateDir);
  const changes: string[] = [];
  const warnings: string[] = [];
  if (!detected.hasLegacy) {
    return { changes, warnings };
  }
  if (!safeStatSync(detected.sourcePath)?.isFile()) {
    archiveLegacyDebugProxySqlite({ sourcePath: detected.sourcePath, changes, warnings });
    if (safeStatSync(`${detected.sourcePath}.migrated`)?.isFile()) {
      archiveLegacyDebugProxyBlobs({ blobDir: detected.blobDir, changes, warnings });
    }
    return { changes, warnings };
  }

  let legacy: ReturnType<typeof readLegacyDebugProxyCapture>;
  try {
    legacy = readLegacyDebugProxyCapture(detected);
  } catch (err) {
    return {
      changes,
      warnings: [
        `Failed reading debug proxy capture sidecar ${detected.sourcePath}: ${String(err)}`,
      ],
    };
  }

  try {
    runOpenClawStateWriteTransaction(
      ({ db }) => {
        const selectBlob = db.prepare(
          `SELECT encoding, size_bytes AS sizeBytes, sha256, data
           FROM capture_blobs
           WHERE blob_id = ?`,
        );
        const insertBlob = db.prepare(
          `INSERT INTO capture_blobs (
            blob_id, content_type, encoding, size_bytes, sha256, data, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const blob of legacy.blobs) {
          const existing = selectBlob.get(blob.blobId) as
            | { encoding?: unknown; sizeBytes?: unknown; sha256?: unknown; data?: Uint8Array }
            | undefined;
          if (existing) {
            if (
              existing.encoding !== "gzip" ||
              Number(existing.sizeBytes) !== blob.sizeBytes ||
              existing.sha256 !== blob.sha256 ||
              !existing.data ||
              !Buffer.from(existing.data).equals(blob.data)
            ) {
              throw new LegacyDebugProxyConflictError("blob", blob.blobId);
            }
            continue;
          }
          insertBlob.run(
            blob.blobId,
            blob.contentType,
            "gzip",
            blob.sizeBytes,
            blob.sha256,
            blob.data,
            blob.createdAt,
          );
        }

        const query = getNodeSqliteKysely<Pick<DB, "capture_sessions" | "capture_events">>(db);
        const selectSession = prepareSqliteQueryTakeFirstSync<
          string,
          {
            startedAt: number;
            endedAt: number | null;
            mode: string;
            sourceScope: string;
            sourceProcess: string;
            proxyUrl: string | null;
          }
        >(db, (parameter) =>
          query
            .selectFrom("capture_sessions")
            .select([
              "started_at as startedAt",
              "ended_at as endedAt",
              "mode",
              "source_scope as sourceScope",
              "source_process as sourceProcess",
              "proxy_url as proxyUrl",
            ])
            .where(
              "id",
              "=",
              parameter((id) => id),
            ),
        );
        const insertSession = db.prepare(
          `INSERT INTO capture_sessions (
            id, started_at, ended_at, mode, source_scope, source_process, proxy_url
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const session of legacy.sessions) {
          const values = [
            session.id,
            normalizeSqliteInteger(session.started_at),
            normalizeSqliteInteger(session.ended_at),
            session.mode,
            session.source_scope,
            session.source_process,
            session.proxy_url,
          ] satisfies SQLInputValue[];
          const existing = selectSession(session.id);
          if (existing) {
            const expected = {
              startedAt: values[1],
              endedAt: values[2],
              mode: values[3],
              sourceScope: values[4],
              sourceProcess: values[5],
              proxyUrl: values[6],
            };
            if (JSON.stringify(existing) !== JSON.stringify(expected)) {
              throw new LegacyDebugProxyConflictError("session", session.id);
            }
            continue;
          }
          insertSession.run(...values);
        }

        const existingEventCount = prepareSqliteQueryTakeFirstSync<
          SQLInputValue[],
          { count: number }
        >(db, (parameter) =>
          query
            .selectFrom("capture_events")
            .select((eb) => eb.fn.countAll<number>().as("count"))
            .where((eb) =>
              eb.and(
                CAPTURE_EVENT_COLUMNS.map((column, index) =>
                  engineNullSafeEqual(
                    db,
                    eb.ref(column),
                    // SAFETY: eventValues maps these same columns in this order.
                    parameter((values) => values[index]!),
                  ),
                ),
              ),
            ),
        );
        const insertEvent = db.prepare(
          `INSERT INTO capture_events (${CAPTURE_EVENT_COLUMNS.join(", ")})
           VALUES (${CAPTURE_EVENT_COLUMNS.map(() => "?").join(", ")})`,
        );
        for (const event of legacy.events) {
          const values = eventValues(event);
          const identity = JSON.stringify(values);
          const counts = legacy.eventCounts.get(identity);
          const seenCount = (counts?.seenCount ?? 0) + 1;
          const existingCount = counts?.existingCount ?? existingEventCount(values)?.count ?? 0;
          if (counts) {
            legacy.eventCounts.update(identity, seenCount);
          } else {
            legacy.eventCounts.insert(identity, seenCount, existingCount);
          }
          if (seenCount > existingCount) {
            insertEvent.run(...values);
          }
        }
      },
      { env: { ...process.env, OPENCLAW_STATE_DIR: params.stateDir } },
    );
    legacy.eventCounts.close();
    changes.push(
      `Migrated ${legacy.sessionCount} debug proxy capture ${legacy.sessionCount === 1 ? "session" : "sessions"}, ${legacy.eventCount} ${legacy.eventCount === 1 ? "event" : "events"}, and ${legacy.blobCount} ${legacy.blobCount === 1 ? "blob" : "blobs"} → shared SQLite state`,
    );
  } catch (err) {
    legacy.eventCounts.close();
    const detail =
      err instanceof LegacyDebugProxyConflictError
        ? `${err.kind} ${err.id} already exists with different data`
        : String(err);
    return {
      changes,
      warnings: [`Failed migrating debug proxy capture sidecar ${detected.sourcePath}: ${detail}`],
    };
  }

  archiveLegacyDebugProxySqlite({ sourcePath: detected.sourcePath, changes, warnings });
  if (
    !safeStatSync(detected.sourcePath)?.isFile() &&
    safeStatSync(`${detected.sourcePath}.migrated`)?.isFile()
  ) {
    archiveLegacyDebugProxyBlobs({ blobDir: detected.blobDir, changes, warnings });
    for (const blobDir of legacy.blobDirs) {
      if (
        path.resolve(blobDir) === path.resolve(detected.blobDir) ||
        !safeStatSync(blobDir)?.isDirectory()
      ) {
        continue;
      }
      warnings.push(
        `Left migrated debug proxy capture blobs in stored session directory: ${blobDir}`,
      );
    }
  }
  return { changes, warnings };
}
