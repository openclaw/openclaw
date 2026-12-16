import { createHash } from "node:crypto";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  appendSqliteTranscriptSnapshotDigestRow,
  createEmptySqliteTranscriptSnapshotDigest,
  type SqliteTranscriptSnapshotDigest,
  type SqliteTranscriptStorageRow,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { getSessionKysely } from "../config/sessions/session-accessor.sqlite-scope.js";
import { iterateSessionColdRecords } from "../config/sessions/session-cold-storage-chunks.js";
import { readSessionColdTranscript } from "../config/sessions/session-cold-storage-state.js";
import {
  readTranscriptPayload,
  transcriptEventJsonSql,
} from "../config/sessions/transcript-payload.js";
import { executeSqliteQuerySync, iterateSqliteQuerySync } from "../infra/kysely-sync.js";
import { tableExists, tableHasColumn } from "../state/openclaw-state-db-schema-helpers.js";

type TranscriptSnapshotDigest = SqliteTranscriptSnapshotDigest;

type ReadOnlyTranscriptSnapshot =
  | {
      ok: true;
      snapshot: TranscriptSnapshotDigest;
      updates: Array<{ eventJson: string; seq: number }>;
      hasMalformedRow: boolean;
    }
  | { ok: false; error: unknown };

function resetReadIterator(iterator: ReturnType<StatementSync["iterate"]> | undefined): void {
  try {
    iterator?.return?.();
  } catch {}
}

export class ReadOnlySqliteTranscriptReader {
  private labelDetection?: StatementSync;
  private labelCandidate?: StatementSync;
  private labelSnapshot?: StatementSync;
  private headerSnapshot?: StatementSync;
  private sessionKey?: StatementSync;
  private readonly compressed: boolean;
  private readonly eventJsonSql: string;
  private readonly labelRowsSql: string;
  private readonly labelDetectionSql: string;

  constructor(
    private readonly database: DatabaseSync,
    private readonly sourceStorePath?: string,
  ) {
    this.compressed = tableHasColumn(database, "transcript_events", "event_zstd");
    this.eventJsonSql = this.compressed
      ? transcriptEventJsonSql(database).compile(getSessionKysely(database)).sql
      : "event_json";
    this.labelRowsSql = `SELECT ${this.eventJsonSql} AS event_json, seq FROM transcript_events WHERE session_id = ? ORDER BY seq ASC`;
    this.labelDetectionSql = this.compressed
      ? "SELECT event_json, navigation_json, seq FROM transcript_events WHERE session_id = ? ORDER BY seq ASC"
      : this.labelRowsSql;
  }

  sessionIds(includeCold = false): string[] {
    if (!tableExists(this.database, "transcript_events")) {
      return [];
    }
    const db = getSessionKysely(this.database);
    let query = db.selectFrom("transcript_events").select("session_id").distinct();
    if (tableExists(this.database, "session_transcript_cold_archives")) {
      query = includeCold
        ? query.union(db.selectFrom("session_transcript_cold_archives").select("session_id"))
        : query.where("session_id", "not in", (eb) =>
            eb.selectFrom("session_transcript_cold_archives").select("session_id"),
          );
    }
    const rows = executeSqliteQuerySync(this.database, query.orderBy("session_id", "asc")).rows;
    return rows.flatMap((row) => (typeof row.session_id === "string" ? [row.session_id] : []));
  }

  headerlessSessionIds(reportError: (sessionId: string, error: unknown) => void): string[] {
    if (!tableExists(this.database, "transcript_events")) {
      return [];
    }
    const db = getSessionKysely(this.database);
    const firstRows = db
      .selectFrom("transcript_events")
      .$if(tableExists(this.database, "session_transcript_cold_archives"), (query) =>
        query.where("session_id", "not in", (eb) =>
          eb.selectFrom("session_transcript_cold_archives").select("session_id"),
        ),
      )
      .select("session_id")
      .select((eb) => eb.fn.min<number>("seq").as("seq"))
      .groupBy("session_id")
      .as("first");
    const firstEvents = db
      .selectFrom("transcript_events as event")
      .innerJoin(firstRows, (join) =>
        join
          .onRef("event.session_id", "=", "first.session_id")
          .onRef("event.seq", "=", "first.seq"),
      )
      .select(["event.session_id", "event.event_json"]);
    const query = this.compressed
      ? firstEvents.select(["event.event_zstd", "event.event_utf8_bytes"])
      : firstEvents.select((eb) => [
          eb.val(null).as("event_zstd"),
          eb.val(null).as("event_utf8_bytes"),
        ]);
    const candidates: string[] = [];
    for (const row of iterateSqliteQuerySync(this.database, query)) {
      if (typeof row.session_id !== "string") {
        continue;
      }
      let eventJson: unknown;
      try {
        eventJson = this.compressed ? readTranscriptPayload(row) : row.event_json;
      } catch (error) {
        reportError(row.session_id, error);
        continue;
      }
      if (typeof eventJson !== "string") {
        candidates.push(row.session_id);
        continue;
      }
      let first: unknown;
      try {
        first = JSON.parse(eventJson);
      } catch {
        continue;
      }
      if (isRecord(first) && first.type !== "session") {
        candidates.push(row.session_id);
      }
    }
    return candidates.toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  }

  labelRepairSnapshot(
    sessionId: string,
    needsRepair: (event: unknown) => boolean,
    mayNeedRepair: (eventJson: string) => boolean,
  ): ReadOnlyTranscriptSnapshot {
    let iterator: ReturnType<StatementSync["iterate"]> | undefined;
    try {
      this.labelDetection ??= this.database.prepare(this.labelDetectionSql);
      iterator = this.labelDetection.iterate(sessionId);
      for (const row of iterator) {
        if (typeof row.seq !== "number") {
          continue;
        }
        let eventJson = row.event_json;
        if (typeof eventJson !== "string") {
          if (typeof row.navigation_json === "string") {
            const { navigation }: { navigation: unknown } = JSON.parse(row.navigation_json);
            if (
              !isRecord(navigation) ||
              navigation.type !== "message" ||
              !isRecord(navigation.message) ||
              (navigation.message.role !== "user" && navigation.message.role !== "assistant")
            ) {
              continue;
            }
          }
          this.labelCandidate ??= this.database.prepare(
            `SELECT ${this.eventJsonSql} AS event_json FROM transcript_events WHERE session_id = ? AND seq = ?`,
          );
          eventJson = this.labelCandidate.get(sessionId, row.seq)?.event_json ?? null;
        }
        if (typeof eventJson !== "string" || !mayNeedRepair(eventJson)) {
          continue;
        }
        let event: unknown;
        try {
          event = JSON.parse(eventJson);
        } catch {
          continue;
        }
        if (!needsRepair(event)) {
          continue;
        }

        let snapshot = createEmptySqliteTranscriptSnapshotDigest();
        const updates: Array<{ eventJson: string; seq: number }> = [];
        let hasMalformedRow = false;
        this.labelSnapshot ??= this.database.prepare(this.labelRowsSql);
        iterator = this.labelSnapshot.iterate(sessionId);
        for (const candidate of iterator) {
          if (typeof candidate.event_json !== "string" || typeof candidate.seq !== "number") {
            continue;
          }
          snapshot = appendSqliteTranscriptSnapshotDigestRow(snapshot, {
            seq: candidate.seq,
            eventJson: candidate.event_json,
          });
          let candidateEvent: unknown;
          try {
            candidateEvent = JSON.parse(candidate.event_json);
          } catch {
            hasMalformedRow = true;
            continue;
          }
          if (mayNeedRepair(candidate.event_json) && needsRepair(candidateEvent)) {
            updates.push({ eventJson: JSON.stringify(candidateEvent), seq: candidate.seq });
          }
        }
        return {
          ok: true,
          snapshot,
          updates,
          hasMalformedRow,
        };
      }
      return {
        ok: true,
        snapshot: createEmptySqliteTranscriptSnapshotDigest(),
        updates: [],
        hasMalformedRow: false,
      };
    } catch (error) {
      resetReadIterator(iterator);
      return { ok: false, error };
    }
  }

  userPromptRepairSnapshot<Plan>(
    sessionId: string,
    isCandidate: (event: unknown) => boolean,
    planner: (rows: Iterable<Pick<SqliteTranscriptStorageRow, "eventJson" | "seq">>) => Plan,
  ):
    | {
        ok: true;
        snapshot: TranscriptSnapshotDigest;
        plan: Plan;
        cold: boolean;
      }
    | { ok: false; error: unknown } {
    let iterator: ReturnType<StatementSync["iterate"]> | undefined;
    try {
      const archive = tableExists(this.database, "session_transcript_cold_archives")
        ? readSessionColdTranscript(this.database, sessionId)
        : undefined;
      const database = this.database;
      const storePath = archive ? (this.sourceStorePath ?? database.location()) : undefined;
      if (archive?.storage === "file" && !storePath) {
        throw new Error("Cold transcript source path is unavailable");
      }
      const coldRows = function* () {
        if (archive) {
          for (const record of iterateSessionColdRecords(database, storePath ?? "", archive)) {
            if (record.kind === "event") {
              yield { eventJson: record.row.event_json, seq: record.row.seq };
            }
          }
        }
      };
      let candidateFound = false;
      if (archive) {
        for (const row of coldRows()) {
          if (isCandidate(JSON.parse(row.eventJson))) {
            candidateFound = true;
            break;
          }
        }
      } else {
        this.labelDetection ??= database.prepare(this.labelDetectionSql);
        iterator = this.labelDetection.iterate(sessionId);
        for (const row of iterator) {
          if (typeof row.seq !== "number") {
            throw new Error("Transcript row is unavailable");
          }
          let eventJson = row.event_json;
          if (typeof eventJson !== "string") {
            if (typeof row.navigation_json === "string") {
              const { navigation }: { navigation: unknown } = JSON.parse(row.navigation_json);
              if (
                isRecord(navigation) &&
                (navigation.type !== "message" ||
                  (isRecord(navigation.message) && navigation.message.role !== "user"))
              ) {
                continue;
              }
            }
            this.labelCandidate ??= database.prepare(
              `SELECT ${this.eventJsonSql} AS event_json FROM transcript_events WHERE session_id = ? AND seq = ?`,
            );
            eventJson = this.labelCandidate.get(sessionId, row.seq)?.event_json;
          }
          if (typeof eventJson !== "string") {
            throw new Error("Transcript payload is unavailable");
          }
          if (isCandidate(JSON.parse(eventJson))) {
            candidateFound = true;
            break;
          }
        }
      }
      let snapshot = createEmptySqliteTranscriptSnapshotDigest();
      if (!candidateFound) {
        return { ok: true, snapshot, plan: planner([]), cold: Boolean(archive) };
      }
      if (!archive) {
        this.labelSnapshot ??= database.prepare(this.labelRowsSql);
        iterator = this.labelSnapshot.iterate(sessionId);
      }
      const hotRows = function* () {
        if (iterator) {
          for (const row of iterator) {
            if (typeof row.event_json !== "string" || typeof row.seq !== "number") {
              throw new Error("Transcript row is unavailable");
            }
            yield { eventJson: row.event_json, seq: row.seq };
          }
        }
      };
      let complete = false;
      const verifiedRows = function* () {
        for (const row of archive ? coldRows() : hotRows()) {
          JSON.parse(row.eventJson);
          snapshot = appendSqliteTranscriptSnapshotDigestRow(snapshot, row);
          yield row;
        }
        complete = true;
      };
      const rows = verifiedRows();
      try {
        const plan = planner(rows);
        if (!complete) {
          throw new Error("Transcript planner did not consume the complete history");
        }
        return { ok: true, snapshot, plan, cold: Boolean(archive) };
      } finally {
        rows.return();
      }
    } catch {
      resetReadIterator(iterator);
      return { ok: false, error: new Error("Transcript contains unreadable or malformed rows") };
    }
  }

  headerlessSnapshot(
    sessionId: string,
    acceptRow: (row: SqliteTranscriptStorageRow) => boolean,
  ):
    | { ok: true; snapshot: TranscriptSnapshotDigest; createdAt: number[]; sessionKey?: string }
    | { ok: false; error: unknown } {
    let iterator: ReturnType<StatementSync["iterate"]> | undefined;
    try {
      this.sessionKey ??= this.database.prepare(
        "SELECT session_key FROM session_windows WHERE session_id = ? LIMIT 1",
      );
      const sessionKeyRow = this.sessionKey.get(sessionId);
      const hash = createHash("sha256");
      const createdAt: number[] = [];
      let count = 0;
      let lastSeq: number | null = null;
      this.headerSnapshot ??= this.database.prepare(
        `SELECT created_at, ${this.eventJsonSql} AS event_json, seq FROM transcript_events WHERE session_id = ? ORDER BY seq ASC`,
      );
      iterator = this.headerSnapshot.iterate(sessionId);
      for (const row of iterator) {
        if (
          typeof row.created_at !== "number" ||
          typeof row.event_json !== "string" ||
          typeof row.seq !== "number"
        ) {
          return {
            ok: false,
            error: new Error(`Invalid transcript row metadata for session ${sessionId}`),
          };
        }
        const storageRow = {
          createdAt: row.created_at,
          eventJson: row.event_json,
          seq: row.seq,
        };
        if (!acceptRow(storageRow)) {
          return {
            ok: true,
            snapshot: { count: 0, lastSeq: null, sha256: createHash("sha256").digest("hex") },
            createdAt: [],
          };
        }
        hash.update(JSON.stringify([storageRow.createdAt, storageRow.eventJson, storageRow.seq]));
        count++;
        lastSeq = storageRow.seq;
        createdAt.push(storageRow.createdAt);
      }
      return {
        ok: true,
        snapshot: { count, lastSeq, sha256: hash.digest("hex") },
        createdAt,
        ...(typeof sessionKeyRow?.session_key === "string"
          ? { sessionKey: sessionKeyRow.session_key }
          : {}),
      };
    } catch (error) {
      resetReadIterator(iterator);
      return { ok: false, error };
    }
  }
}
