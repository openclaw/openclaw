import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { TextDecoder } from "node:util";
import { safeStatSync } from "@openclaw/fs-safe/path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { note } from "../../packages/terminal-core/src/note.js";
import {
  classifySessionFileEntry,
  migrateSessionFileEntryToCurrentVersion,
  normalizeLoadedFileEntry,
  type SessionFileEntryMigrationState,
} from "../agents/sessions/session-manager-codec.js";
import type { FileEntry } from "../agents/sessions/session-manager-types.js";
import { extractGeneratedTranscriptSessionId } from "../config/sessions/generated-transcript-session-id.js";
import type { TranscriptEvent } from "../config/sessions/session-accessor.js";
import {
  getSessionKysely,
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import { createDatabaseFolderOwnerResolver } from "../config/sessions/session-database-folder-owner.js";
import {
  equivalentLegacySessionHeaders,
  parseOpaqueLeafEntry,
  parseParentLinkedOpaqueEntry,
} from "../config/sessions/session-entry-codec.js";
import { transcriptEventReadBytesSql } from "../config/sessions/session-transcript-read-bytes.js";
import type { SessionStoreTarget as ResolvedSessionStoreTarget } from "../config/sessions/targets.js";
import {
  resolveAllAgentSessionStoreCandidateTargetsSync,
  resolveConfiguredAgentDatabaseTargets,
} from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import { createRetainedAgentDatabaseMatcher } from "../state/agent-deletion-discovery.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.js";
import { tableExists, tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";
import { getDatabaseEngineInput } from "./database-engine/context.js";
import { isTruthyEnvValue } from "./env.js";
import { executeSqliteQuerySync } from "./kysely-sync.js";
import type { EngineConnection } from "./sql-connection.js";
import { openSqliteReadOnlyDatabase } from "./sqlite-snapshot-source.js";

type SessionStoreTarget = ResolvedSessionStoreTarget & { sqlitePath?: string };

export type ExistingAgentDatabaseTarget = SessionStoreTarget & { sqlitePath: string };

export type ReadOnlySqliteValidationSnapshot = {
  sessionIdsBySessionKey: ReadonlyMap<string, string>;
  sessionKeysBySessionId: ReadonlyMap<string, string>;
  transcriptEventCountsBySessionId: ReadonlyMap<string, number>;
  archivedSessionIds: ReadonlySet<string>;
};

type ReadOnlySqliteResult<T> = { ok: true; value: T } | { error: unknown; ok: false };
type ReadOnlySqliteValidationSnapshotResult =
  | { ok: true; snapshot: ReadOnlySqliteValidationSnapshot }
  | { error: unknown; ok: false };
type SessionIdentityRow = { session_id: string; session_key: string };
type ActiveTranscriptRow = SessionIdentityRow & { session_file?: string | null };

type ReadOnlySqliteDbStatsResult =
  | {
      ok: true;
      stats: {
        dbSizeBytes: number;
        integrityCheck?: string;
        largestSessions: Array<{ events: number; rowBytes: number; sessionId: string }>;
        totalTranscriptRowBytes: number;
        walSizeBytes: number;
      };
    }
  | { error: unknown; ok: false };

type TranscriptEventCountResult =
  | { status: "ok"; events: number }
  | { status: "missing" }
  | { status: "malformed"; message: string };

const JSONL_READ_CHUNK_BYTES = 64 * 1024;
const MAX_LEGACY_COMPACTION_TARGETS = 100_000;

export function readLegacyPrimaryTranscriptIdentity(
  filePath: string,
  originalPath: string,
  retainedSharedAliasIds?: ReadonlySet<string>,
  registered = false,
): { sessionId: string; filenameId: string; updatedAt: number } | undefined {
  const filename = path.basename(originalPath);
  const filenameId =
    extractGeneratedTranscriptSessionId(filename) ?? filename.slice(0, -".jsonl".length);
  let sessionId: string | undefined;
  let header: Record<string, unknown> | undefined;
  let version = 1;
  let messages = 0;
  for (const { event: raw } of iterateTranscriptEvents(filePath, false)) {
    if (!isRecord(raw) || raw.traceSchema !== undefined) {
      return undefined;
    }
    if (!header) {
      const id = raw.id ?? raw.sessionId;
      if (
        raw.type !== "session" ||
        typeof id !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)
      ) {
        return undefined;
      }
      if (id !== filenameId && retainedSharedAliasIds?.has(id)) {
        return undefined;
      }
      version = typeof raw.version === "number" ? raw.version : 1;
      if (!Number.isInteger(version) || version < 1 || version > 3) {
        throw new Error("Unsupported primary transcript version");
      }
      sessionId = id;
      header = raw;
      continue;
    }
    if (raw.type === "session") {
      if (equivalentLegacySessionHeaders(header, raw)) {
        continue;
      }
      throw new Error("Multiple primary transcript headers");
    }
    const classified = classifySessionFileEntry(raw, version);
    if (
      !classified.recognized &&
      !parseOpaqueLeafEntry(raw) &&
      !parseParentLinkedOpaqueEntry(raw)
    ) {
      if (registered) {
        continue;
      }
      throw new Error("Unrecognized primary transcript record");
    }
    if (classified.recognized && classified.entry.type === "message") {
      messages += 1;
    }
  }
  return sessionId && (messages > 0 || registered)
    ? { sessionId, filenameId, updatedAt: Math.max(0, Math.floor(fs.statSync(filePath).mtimeMs)) }
    : undefined;
}

export function countTranscriptEventsForPath(
  transcriptPath: string | undefined,
): TranscriptEventCountResult {
  if (!transcriptPath) {
    return { status: "ok", events: 0 };
  }
  if (!fs.existsSync(transcriptPath)) {
    return { status: "missing" };
  }
  let events = 0;
  try {
    for (const line of iterateJsonlLinesSync(transcriptPath)) {
      if (!JSON.parse(line)) {
        continue;
      }
      events += 1;
    }
    return { status: "ok", events };
  } catch (err) {
    return {
      status: "malformed",
      message: `${transcriptPath}: ${String(err)}. Only the readable prefix can be imported; the original remains protected for recovery.`,
    };
  }
}

export function createTranscriptEventReader(
  transcriptPath: string,
  sessionId: string,
  allowMalformedPrefix = false,
  sourceFingerprint = readTranscriptFingerprint(transcriptPath),
  originalSourcePath = transcriptPath,
): (append: (event: TranscriptEvent) => void) => () => void {
  return (append) => {
    const plan = planTranscriptImport(transcriptPath, allowMalformedPrefix);
    assertTranscriptFileUnchanged(transcriptPath, sourceFingerprint);
    const idPrefix = createHash("sha256")
      .update(originalSourcePath)
      .update("\0")
      .update(sessionId)
      .digest("hex")
      .slice(0, 16);
    assertTranscriptFileUnchanged(transcriptPath, sourceFingerprint);
    const migratedTargetIds = new Map<number, string>();
    const migrationState: SessionFileEntryMigrationState = {
      createEntryId: (originalIndex) => `${idPrefix}-${originalIndex.toString(36)}`,
      previousId: null,
      resolveOriginalEntryId: (originalIndex) => migratedTargetIds.get(originalIndex),
      sourceVersion: plan.sourceVersion,
    };
    for (const { event: loadedEvent, originalIndex } of iterateTranscriptEvents(
      transcriptPath,
      allowMalformedPrefix,
    )) {
      let event = loadedEvent;
      if (plan.sourceVersion >= 2) {
        recordLegacyCompactionTarget(event, plan.compactionTargetIndexes);
      }
      let recognizedEvent: FileEntry | undefined;
      if (originalIndex === plan.headerIndex) {
        const canonicalHeader = {
          ...event,
          id: sessionId,
          type: "session" as const,
          timestamp: typeof event.timestamp === "string" ? event.timestamp : "",
          cwd: "cwd" in event && typeof event.cwd === "string" ? event.cwd : "",
        };
        Reflect.deleteProperty(canonicalHeader, "sessionId");
        event = canonicalHeader;
        recognizedEvent = event;
      } else {
        const classified = classifySessionFileEntry(event, plan.sourceVersion);
        recognizedEvent = classified.recognized ? classified.entry : undefined;
      }

      if (recognizedEvent) {
        migrateSessionFileEntryToCurrentVersion(recognizedEvent, originalIndex, migrationState);
        if (
          plan.sourceVersion < 2 &&
          recognizedEvent.type !== "session" &&
          plan.compactionTargetIndexes.has(originalIndex)
        ) {
          migratedTargetIds.set(originalIndex, recognizedEvent.id);
        }
        event = recognizedEvent;
      }
      append(event as TranscriptEvent);
    }
    assertTranscriptFileUnchanged(transcriptPath, sourceFingerprint);
    return () => assertTranscriptFileUnchanged(transcriptPath, sourceFingerprint);
  };
}

type TranscriptImportPlan = {
  compactionTargetIndexes: Set<number>;
  headerIndex: number;
  sourceVersion: number;
};

class TranscriptImportLimitError extends Error {}

export type TranscriptFileFingerprint = Pick<
  fs.BigIntStats,
  "ctimeNs" | "dev" | "ino" | "mtimeNs" | "size"
>;

export function readTranscriptFingerprint(transcriptPath: string): TranscriptFileFingerprint {
  const stat = fs.statSync(transcriptPath, { bigint: true });
  return {
    ctimeNs: stat.ctimeNs,
    dev: stat.dev,
    ino: stat.ino,
    mtimeNs: stat.mtimeNs,
    size: stat.size,
  };
}

function assertTranscriptFileUnchanged(
  transcriptPath: string,
  expected: TranscriptFileFingerprint,
): void {
  const current = readTranscriptFingerprint(transcriptPath);
  if (
    current.ctimeNs !== expected.ctimeNs ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.mtimeNs !== expected.mtimeNs ||
    current.size !== expected.size
  ) {
    throw new Error(
      "Legacy transcript changed during import; stop active session writers and rerun `openclaw doctor --fix`.",
    );
  }
}

function planTranscriptImport(
  transcriptPath: string,
  allowMalformedPrefix: boolean,
): TranscriptImportPlan {
  const plan: TranscriptImportPlan = {
    compactionTargetIndexes: new Set(),
    headerIndex: -1,
    sourceVersion: 1,
  };
  for (const { event, originalIndex } of iterateTranscriptEvents(
    transcriptPath,
    allowMalformedPrefix,
  )) {
    if (plan.headerIndex < 0 && isRecord(event) && event.type === "session") {
      plan.headerIndex = originalIndex;
      plan.sourceVersion = typeof event.version === "number" ? event.version : 1;
      if (plan.sourceVersion >= 2) {
        return plan;
      }
    }
    recordLegacyCompactionTarget(event, plan.compactionTargetIndexes);
  }
  return plan;
}

function recordLegacyCompactionTarget(event: FileEntry, targets: Set<number>): void {
  if (
    isRecord(event) &&
    event.type === "compaction" &&
    Number.isInteger(event.firstKeptEntryIndex) &&
    Number(event.firstKeptEntryIndex) >= 0
  ) {
    const targetIndex = Number(event.firstKeptEntryIndex);
    if (!targets.has(targetIndex) && targets.size >= MAX_LEGACY_COMPACTION_TARGETS) {
      throw new TranscriptImportLimitError(
        `Transcript has more than ${MAX_LEGACY_COMPACTION_TARGETS} legacy compaction targets`,
      );
    }
    targets.add(targetIndex);
  }
}

function* iterateTranscriptEvents(
  transcriptPath: string,
  allowMalformedPrefix: boolean,
): Generator<{ event: FileEntry; originalIndex: number }> {
  let originalIndex = 0;
  try {
    for (const line of iterateJsonlLinesSync(transcriptPath)) {
      const parsed = JSON.parse(line);
      if (!parsed) {
        continue;
      }
      yield {
        event: normalizeLoadedFileEntry(parsed as FileEntry),
        originalIndex,
      };
      originalIndex += 1;
    }
  } catch (error) {
    if (!allowMalformedPrefix || error instanceof TranscriptImportLimitError) {
      throw error;
    }
  }
}

export function readSqliteEntryCount(target: SessionStoreTarget): number {
  const result = readSessionDatabase(resolveTargetSqlitePath(target), (database) => {
    const projection = resolveSessionIdentityProjection(database);
    const raw = projection
      ? database.prepare(`SELECT count(*) AS count FROM ${projection.source}`).get()
      : undefined;
    const row = isRecord(raw) ? raw : undefined;
    return sqliteNumber(row?.count);
  });
  return result.ok ? (result.value ?? 0) : 0;
}

export function readSessionImportValidationSnapshot(
  target: SessionStoreTarget,
  env: NodeJS.ProcessEnv,
): ReadOnlySqliteValidationSnapshotResult {
  if (!getDatabaseEngineInput("agent")) {
    return readOnlySqliteValidationSnapshot(target, env);
  }
  try {
    const result = withOpenClawAgentDatabaseReadOnly(
      ({ db }) => readSessionValidationRows(db),
      resolveTargetSqliteOptions(target, env),
    );
    return { ok: true, snapshot: result.found ? result.value : emptySessionValidationSnapshot() };
  } catch (error) {
    return { ok: false, error };
  }
}

export function readOnlySqliteValidationSnapshot(
  target: SessionStoreTarget,
  env?: NodeJS.ProcessEnv,
): ReadOnlySqliteValidationSnapshotResult {
  const result = readSessionDatabase(
    resolveTargetSqlitePath(target, env),
    readSessionValidationRows,
  );
  return result.ok
    ? { ok: true, snapshot: result.value ?? emptySessionValidationSnapshot() }
    : result;
}

function emptySessionValidationSnapshot(): ReadOnlySqliteValidationSnapshot {
  return {
    sessionIdsBySessionKey: new Map(),
    sessionKeysBySessionId: new Map(),
    transcriptEventCountsBySessionId: new Map(),
    archivedSessionIds: new Set(),
  };
}

function readSessionValidationRows(database: EngineConnection): ReadOnlySqliteValidationSnapshot {
  const projection = resolveSessionIdentityProjection(database);
  const sessionIdsBySessionKey = new Map<string, string>();
  if (projection) {
    const statement = database.prepare(
      `SELECT session_key, ${projection.sessionIdColumn} AS session_id
             FROM ${projection.source}
            ORDER BY session_key`,
    );
    // SAFETY: the selected SQLite columns have stable TEXT identities.
    for (const row of statement.iterate() as Iterable<SessionIdentityRow>) {
      sessionIdsBySessionKey.set(row.session_key, row.session_id);
    }
  }
  const sessionKeysBySessionId = new Map<string, string>();
  if (tableExists(database, "session_windows")) {
    for (const row of database
      .prepare("SELECT session_id, session_key FROM session_windows")
      .iterate()) {
      if (typeof row.session_id === "string" && typeof row.session_key === "string") {
        sessionKeysBySessionId.set(row.session_id, row.session_key);
      }
    }
  }
  const transcriptEventCountsBySessionId = new Map<string, number>();
  if (tableExists(database, "transcript_events")) {
    const statement = database.prepare(
      "SELECT session_id, COUNT(*) AS count FROM transcript_events GROUP BY session_id ORDER BY session_id",
    );
    for (const row of statement.iterate()) {
      if (typeof row.session_id === "string" && typeof row.count === "number") {
        transcriptEventCountsBySessionId.set(row.session_id, row.count);
      }
    }
  }
  const archivedSessionIds = new Set<string>();
  const query = getSessionKysely(database);
  for (const table of [
    "session_transcript_archives",
    "session_transcript_cold_archives",
  ] as const) {
    if (tableExists(database, table)) {
      for (const row of executeSqliteQuerySync(
        database,
        query.selectFrom(table).select("session_id"),
      ).rows) {
        archivedSessionIds.add(row.session_id);
      }
    }
  }
  return {
    sessionIdsBySessionKey,
    sessionKeysBySessionId,
    transcriptEventCountsBySessionId,
    archivedSessionIds,
  };
}

export function scanReadOnlySqliteActiveTranscriptFiles(
  target: SessionStoreTarget,
  visit: (sessionKey: string, sessionId: string, sessionFile?: string) => void,
): { ok: true } | { error: unknown; ok: false } {
  const result = readSessionDatabase(resolveTargetSqlitePath(target), (database) => {
    const projection = resolveSessionIdentityProjection(database);
    if (!projection) {
      return;
    }
    const statement = database.prepare(
      `SELECT session_key, ${projection.sessionIdColumn} AS session_id,
                CASE WHEN json_valid(entry_json)
                  THEN json_extract(entry_json, '$.sessionFile') END AS session_file
           FROM ${projection.source}
          ORDER BY session_key`,
    );
    // SAFETY: the query returns typed identities plus an optional JSON string.
    const rows = statement.iterate() as Iterable<ActiveTranscriptRow>;
    for (const row of rows) {
      visit(row.session_key, row.session_id, row.session_file ?? undefined);
    }
  });
  return result.ok ? { ok: true } : result;
}

function readSessionDatabase<T>(
  sqlitePath: string,
  read: (database: DatabaseSync) => T,
): ReadOnlySqliteResult<T | undefined> {
  if (!fs.existsSync(sqlitePath)) {
    return { ok: true, value: undefined };
  }
  let database: DatabaseSync | undefined;
  try {
    database = openSqliteReadOnlyDatabase(sqlitePath, { readOnly: true });
    return { ok: true, value: read(database) };
  } catch (error) {
    return { error, ok: false };
  } finally {
    database?.close();
  }
}

function resolveSessionIdentityProjection(database: EngineConnection) {
  if (tableExists(database, "session_nodes")) {
    return {
      sessionIdColumn: "current_session_id",
      source: `session_nodes WHERE ${tableHasColumn(database, "session_nodes", "entry_valid") ? "entry_valid = 1" : "entry_json <> '{}'"}`,
    };
  }
  return tableExists(database, "session_entries")
    ? { sessionIdColumn: "session_id", source: "session_entries" }
    : undefined;
}

export function readOnlySqliteDbStats(
  target: SessionStoreTarget,
  check: "quick" | "full",
): ReadOnlySqliteDbStatsResult {
  const sqlitePath = resolveTargetSqlitePath(target);
  const result = readSessionDatabase(sqlitePath, (database) => {
    const hasTranscriptEvents = tableExists(database, "transcript_events");
    const pragma = check === "full" ? "integrity_check" : "quick_check";
    const integrityRow = database.prepare(`PRAGMA ${pragma}`).get();
    let totalRow: { row_bytes?: unknown } | undefined;
    let largestRows: Array<{ events?: unknown; row_bytes?: unknown; session_id?: unknown }> = [];
    if (hasTranscriptEvents) {
      const eventBytes = tableHasColumn(database, "transcript_events", "event_zstd")
        ? transcriptEventReadBytesSql().compile(getSessionKysely(database)).sql
        : "octet_length(event_json)";
      totalRow = database
        .prepare(`SELECT COALESCE(SUM(${eventBytes}), 0) AS row_bytes FROM transcript_events`)
        .get();
      largestRows = database
        .prepare(
          `
          SELECT session_id, COUNT(*) AS events, COALESCE(SUM(${eventBytes}), 0) AS row_bytes
          FROM transcript_events
          GROUP BY session_id
          ORDER BY row_bytes DESC, events DESC, session_id ASC
          LIMIT 5
        `,
        )
        .all();
    }
    return {
      dbSizeBytes: safeStatSync(sqlitePath)?.size ?? 0,
      integrityCheck: typeof integrityRow?.[pragma] === "string" ? integrityRow[pragma] : undefined,
      largestSessions: largestRows.flatMap((row) => {
        if (typeof row.session_id !== "string") {
          return [];
        }
        return [
          {
            events: sqliteNumber(row.events),
            rowBytes: sqliteNumber(row.row_bytes),
            sessionId: row.session_id,
          },
        ];
      }),
      totalTranscriptRowBytes: sqliteNumber(totalRow?.row_bytes),
      walSizeBytes: safeStatSync(`${sqlitePath}-wal`)?.size ?? 0,
    };
  });
  return result.ok
    ? {
        ok: true,
        stats: result.value ?? {
          dbSizeBytes: 0,
          largestSessions: [],
          totalTranscriptRowBytes: 0,
          walSizeBytes: safeStatSync(`${sqlitePath}-wal`)?.size ?? 0,
        },
      }
    : result;
}

export function resolveTargetSqliteOptions(target: SessionStoreTarget, env?: NodeJS.ProcessEnv) {
  return toDatabaseOptions(
    resolveSqliteReadScope({
      agentId: target.agentId,
      env,
      storePath: target.sqlitePath ?? target.storePath,
    }),
  );
}

export function resolveTargetSqlitePath(
  target: SessionStoreTarget,
  env?: NodeJS.ProcessEnv,
): string {
  return resolveOpenClawAgentSqlitePath(resolveTargetSqliteOptions(target, env));
}

const deferredByUpdate = new Set<string>();

export function projectExistingAgentDatabaseTargets(
  targets: readonly SessionStoreTarget[],
  env: NodeJS.ProcessEnv,
  cfg: OpenClawConfig,
  options: { includeFormerOwners?: boolean } = {},
): ExistingAgentDatabaseTarget[] {
  const seenPaths = new Set<string>();
  const isRetained = createRetainedAgentDatabaseMatcher(env, () =>
    resolveConfiguredAgentDatabaseTargets(cfg, { env }),
  );
  const resolveFolderOwner = createDatabaseFolderOwnerResolver(cfg, env);
  return targets.flatMap((target) => {
    if (
      isRetained(target.storePath, target.agentId) ||
      readAgentDatabaseAdmissionRefusal(target.agentId, { env })
    ) {
      return [];
    }
    const sqlitePath = resolveTargetSqlitePath(target, env);
    if (
      isRetained(sqlitePath, target.agentId) ||
      seenPaths.has(sqlitePath) ||
      !fs.existsSync(sqlitePath)
    ) {
      return [];
    }
    seenPaths.add(sqlitePath);
    const owner = resolveFolderOwner(target.agentId, sqlitePath);
    if (owner.confirmed && owner.agentId === target.agentId) {
      return [{ agentId: owner.agentId, sqlitePath, storePath: target.storePath }];
    }
    // Repairs that move or merge history must not see a former database.
    if (!options.includeFormerOwners || !owner.confirmed || isRetained(sqlitePath, owner.agentId)) {
      return [];
    }
    if (isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS)) {
      if (!deferredByUpdate.has(sqlitePath)) {
        deferredByUpdate.add(sqlitePath);
        note(
          `Did not update ${sqlitePath} during the update: it is a former database of agent "${owner.agentId}". Run openclaw doctor --fix to update it, or leave it as it is.`,
          "Doctor warnings",
        );
      }
      return [];
    }
    return [{ agentId: owner.agentId, sqlitePath, storePath: sqlitePath }];
  });
}

export function listExistingAgentDatabaseTargets(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  options: { includeFormerOwners?: boolean } = {},
): ExistingAgentDatabaseTarget[] {
  return projectExistingAgentDatabaseTargets(
    resolveAllAgentSessionStoreCandidateTargetsSync(cfg, { env }),
    env,
    cfg,
    options,
  );
}

// Former databases are the ones repairs see only when they opt in.
export function listFormerAgentDatabaseTargets(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): ExistingAgentDatabaseTarget[] {
  const current = new Set(listExistingAgentDatabaseTargets(cfg, env).map((t) => t.sqlitePath));
  const explicitEnv = { ...env, OPENCLAW_UPDATE_IN_PROGRESS: undefined };
  return listExistingAgentDatabaseTargets(cfg, explicitEnv, { includeFormerOwners: true }).filter(
    (target) => !current.has(target.sqlitePath),
  );
}

export function listUnconfirmedFormerDatabaseTargets(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): ExistingAgentDatabaseTarget[] {
  const resolveFolderOwner = createDatabaseFolderOwnerResolver(cfg, env);
  return resolveAllAgentSessionStoreCandidateTargetsSync(cfg, { env }).flatMap((target) => {
    const sqlitePath = resolveTargetSqlitePath(target, env);
    const owner = resolveFolderOwner(target.agentId, sqlitePath);
    return owner.confirmed ? [] : [{ agentId: owner.agentId, sqlitePath, storePath: sqlitePath }];
  });
}

export function* iterateJsonlLinesSync(filePath: string): Generator<string> {
  const fd = fs.openSync(filePath, "r");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const buffer = Buffer.allocUnsafe(JSONL_READ_CHUNK_BYTES);
  let fragments: string[] = [];
  let lineNumber = 0;
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) {
        break;
      }
      const parts = decoder.decode(buffer.subarray(0, bytesRead), { stream: true }).split("\n");
      if (parts.length > 1 && fragments.length > 0) {
        fragments.push(parts[0]!);
        parts[0] = fragments.join("");
        fragments = [];
      }
      for (let index = 0; index < parts.length - 1; index++) {
        lineNumber += 1;
        const text = parts[index]!.trim();
        if (text) {
          yield text;
        }
      }
      fragments.push(parts.at(-1)!);
    }
    fragments.push(decoder.decode());
    const text = fragments.join("").trim();
    if (text) {
      yield text;
    }
  } catch (err) {
    throw new Error(`${filePath}:${lineNumber + 1}: ${String(err)}`, { cause: err });
  } finally {
    fs.closeSync(fd);
  }
}

function sqliteNumber(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  return 0;
}
