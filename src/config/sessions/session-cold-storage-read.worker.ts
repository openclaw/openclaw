import type { DatabaseSync } from "node:sqlite";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok } from "@openclaw/normalization-core/result";
import {
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import {
  createVisibleAssistantResultEventMatcher,
  matchesTranscriptEvent,
} from "../../sessions/transcript-visible-record.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabaseOptions } from "../../state/openclaw-agent-db.js";
import { tableExists, tableHasColumn } from "../../state/openclaw-state-db-schema-helpers.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import type {
  TranscriptEvent,
  LatestTranscriptAssistantText,
} from "./session-accessor.sqlite-contract.js";
import { readSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import {
  appendSqliteTranscriptSnapshotDigestRow,
  createEmptySqliteTranscriptSnapshotDigest,
  type SqliteTranscriptSnapshotDigest,
  type SqliteTranscriptStorageRow,
} from "./session-accessor.sqlite-read.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import {
  hasSessionTranscriptMessageInDatabase,
  readLatestAssistantTextFromDatabase,
  readLatestAssistantMessageEvent,
} from "./session-accessor.sqlite-transcript-metadata-read.js";
import { resolveTranscriptAppendRefusal } from "./session-accessor.sqlite-transcript-write-guard.js";
import { readVerifiedSessionColdChunks } from "./session-cold-storage-chunks.js";
import { decodeSessionColdRecords, SessionColdArchiveError } from "./session-cold-storage-codec.js";
import { prepareArchivedSessionDetachment } from "./session-cold-storage-detach-prepare.worker.js";
import {
  readSessionColdMetadataInDatabase,
  readSessionColdStorageInventory,
} from "./session-cold-storage-inventory.js";
import { createSessionColdPayloadReader } from "./session-cold-storage-payload-read.js";
import { selectArchivedSessionDetachmentCandidates } from "./session-cold-storage-selection.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { SESSION_DETACH_BATCH_SIZE } from "./session-cold-storage.types.js";
import type { SessionTranscriptMatchDiagnostics } from "./session-history-read.types.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import type {
  SessionColdMetadataWorkerResult,
  SessionColdStorageInventoryWorkerInput,
} from "./session-transcript-inventory.types.js";
import { findTranscriptEventMatchingInDatabase } from "./session-transcript-match-read.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { selectTranscriptReport } from "./session-transcript-report-policy.js";
import {
  buildTranscriptReportNavigation,
  canRuleOutTranscriptReport,
  readTranscriptReportEvent,
  readTranscriptReportNavigation,
} from "./session-transcript-report-read.js";
import type { SessionTranscriptEventMatchRequest } from "./session-transcript-worker-read.types.js";
import type {
  SessionTranscriptReportReadInput,
  SessionTranscriptReportReadResult,
} from "./session-transcript-worker.types.js";
import { projectAssistantTranscriptText } from "./transcript-assistant-delivery-read.js";
import { transcriptEventJsonSql } from "./transcript-payload-read.js";

export function readSessionColdStorageInventoryInWorker(
  options: OpenClawAgentDatabaseOptions,
  preview?: SessionColdStorageInventoryWorkerInput["detachPreview"],
) {
  const counts = withOpenClawAgentDatabaseReadOnly((database) => {
    const inventory = readSessionColdStorageInventory(database);
    if (!preview) {
      return inventory;
    }
    const detachPreview = runSqliteReadSnapshotSync(
      database.db,
      () => {
        const candidates = selectArchivedSessionDetachmentCandidates(
          database,
          preview.cutoff,
          SESSION_DETACH_BATCH_SIZE,
        );
        const eligible = candidates.filter((candidate) =>
          prepareArchivedSessionDetachment(
            database,
            database.path,
            candidate,
            preview.admissionIdentities,
          ),
        ).length;
        return { eligible, skipped: candidates.length - eligible };
      },
      { databaseLabel: database.path, operationLabel: "session cold detachment preview" },
    );
    return { ...inventory, detachPreview };
  }, options);
  return counts.found ? counts.value : readSessionColdStorageInventory();
}

export function readSessionColdMetadataInWorker(
  options: OpenClawAgentDatabaseOptions,
  sessionId: string,
  readCustody?: readonly SessionStoreReadCustody[],
): SessionColdMetadataWorkerResult {
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => readSessionColdMetadataInDatabase(database, sessionId, readCustody),
    options,
  );
  return result.found ? result.value : { kind: "cold-metadata", archive: undefined };
}

function hasCurrentSessionColdActiveProjection(
  database: Pick<OpenClawAgentDatabase, "db">,
  archive: Omit<SessionColdArchive, "archive_blob">,
): boolean | undefined {
  const db = getNodeSqliteKysely<DB>(database.db);
  const index = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_transcript_index_state")
      .select(["indexed_seq", "needs_rebuild"])
      .where("session_id", "=", archive.session_id),
  );
  if (!index) {
    return undefined;
  }
  if (index.needs_rebuild !== 0 || index.indexed_seq !== archive.last_seq) {
    return false;
  }
  return !executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_transcript_active_events")
      .select("event_seq")
      .where("session_id", "=", archive.session_id)
      .where("context_eligible", "is", null)
      .limit(1),
  );
}

export function readSessionTranscriptReportInWorker(
  request: SessionTranscriptReportReadInput,
): SessionTranscriptReportReadResult {
  const resolved = { ...request.resolved, env: request.env };
  const scope = { ...resolved, ...request.fence };
  const read = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteReadSnapshotSync<SessionTranscriptReportReadResult>(database.db, () => {
        const entry = readSessionEntryRow(database, resolved.sessionKey, "list")?.entry;
        const refusal = resolveTranscriptAppendRefusal(entry, resolved, scope);
        if (refusal) {
          return err(refusal);
        }
        const { sessionId } = resolved;
        const archive = readSessionColdTranscript(database.db, sessionId);
        if (!archive && canRuleOutTranscriptReport(database, sessionId, request.customTypes)) {
          return ok(undefined);
        }
        const navigation =
          archive && !hasCurrentSessionColdActiveProjection(database, archive)
            ? buildTranscriptReportNavigation(
                (function* () {
                  for (const chunk of readVerifiedSessionColdChunks(
                    database.db,
                    database.path,
                    archive,
                  )) {
                    for (const record of decodeSessionColdRecords(chunk.bytes, chunk.archive)) {
                      if (record.kind === "event") {
                        yield { ...record.row, report_json: null };
                      }
                    }
                  }
                })(),
              )
            : readTranscriptReportNavigation(database, sessionId);
        const readPayload = archive && createSessionColdPayloadReader(database, sessionId);
        if (archive && !readPayload) {
          throw new SessionTranscriptColdError(sessionId);
        }
        return ok(
          selectTranscriptReport(
            navigation.facts(),
            (seq) =>
              readPayload
                ? asOptionalRecord(JSON.parse(readPayload(seq)))
                : readTranscriptReportEvent(database, sessionId, seq),
            { kind: "custom", customTypes: request.customTypes },
          ).latest,
        );
      }),
    { ...request.database, env: request.env },
  );
  return read.found ? read.value : err(resolveTranscriptAppendRefusal(undefined, resolved, scope)!);
}

function findSessionColdTranscriptEvent(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  archive: Omit<SessionColdArchive, "archive_blob">,
  match: (event: TranscriptEvent) => boolean,
  selection?: {
    active?: boolean;
    indexedMessage?: boolean;
    beforeSeq?: number;
    diagnostics?: SessionTranscriptMatchDiagnostics;
  },
): { event: TranscriptEvent } | undefined {
  const activeProjection = selection?.active
    ? hasCurrentSessionColdActiveProjection(database, archive)
    : true;
  const usesLegacyActiveProjection = selection?.active && activeProjection === undefined;
  if (selection?.active && activeProjection === false) {
    throw new SessionTranscriptColdError(archive.session_id);
  }
  let indexReady = !selection?.active || !usesLegacyActiveProjection;
  let unclassified = false;
  let found: { event: TranscriptEvent } | undefined;
  for (const chunk of readVerifiedSessionColdChunks(database.db, database.path, archive, true)) {
    const events: Array<{ seq: number; event_json: string }> = [];
    const identities = new Map<string, number>();
    const messages = new Set<number>();
    const active = new Set<number>();
    for (const record of decodeSessionColdRecords(chunk.bytes, chunk.archive)) {
      if (record.kind === "event" && selection?.diagnostics) {
        selection.diagnostics.rowsVisited++;
        selection.diagnostics.coldRows++;
      }
      if (usesLegacyActiveProjection) {
        if (record.kind === "index") {
          indexReady = !record.row.needs_rebuild && record.row.indexed_seq === archive.last_seq;
        } else if (record.kind === "active" && record.row.context_eligible === null) {
          unclassified = true;
        }
      }
      if (found) {
        continue;
      }
      if (record.kind === "event") {
        if (selection?.beforeSeq === undefined || record.row.seq < selection.beforeSeq) {
          events.push(record.row);
        }
      } else if (record.kind === "identity") {
        if (selection?.active) {
          identities.set(record.row.event_id, record.row.seq);
        }
        if (selection?.indexedMessage && record.row.event_type === "message") {
          messages.add(record.row.seq);
        }
      } else if (record.kind === "active" && record.row.message_position !== null) {
        if (selection?.active) {
          active.add(record.row.event_seq);
        }
      }
    }
    for (let index = events.length - 1; index >= 0 && !found; index--) {
      const row = events[index]!;
      if (selection?.indexedMessage && !messages.has(row.seq)) {
        continue;
      }
      try {
        const event: unknown = JSON.parse(row.event_json);
        if (
          selection?.active &&
          (!active.has(row.seq) ||
            !event ||
            typeof event !== "object" ||
            !("id" in event) ||
            typeof event.id !== "string" ||
            identities.get(event.id) !== row.seq)
        ) {
          continue;
        }
        if (match(event)) {
          found = { event };
        }
      } catch {}
    }
    if (found && !usesLegacyActiveProjection) {
      break;
    }
  }
  if (usesLegacyActiveProjection && (!indexReady || unclassified)) {
    throw new SessionTranscriptColdError(archive.session_id);
  }
  return found;
}

function hasSessionColdTranscriptMessage(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  archive: Omit<SessionColdArchive, "archive_blob">,
): boolean {
  let present = false;
  for (const chunk of readVerifiedSessionColdChunks(database.db, database.path, archive, true)) {
    const unclassifiedMessages = new Set<number>();
    for (const record of decodeSessionColdRecords(chunk.bytes, chunk.archive)) {
      if (present) {
        continue;
      }
      if (record.kind === "event") {
        try {
          const event: unknown = JSON.parse(record.row.event_json);
          if (
            typeof event === "object" &&
            event !== null &&
            "type" in event &&
            event.type === "message"
          ) {
            unclassifiedMessages.add(record.row.seq);
          }
        } catch {}
      } else if (record.kind === "identity" && record.row.event_type !== null) {
        unclassifiedMessages.delete(record.row.seq);
        present = record.row.event_type === "message";
      }
    }
    present ||= unclassifiedMessages.size > 0;
    if (present) {
      break;
    }
  }
  return present;
}

function readColdAware<T>(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
  hot: () => T,
  cold: (archive: Omit<SessionColdArchive, "archive_blob">) => T,
): T {
  return runSqliteReadSnapshotSync(database.db, () => {
    try {
      return hot();
    } catch (error) {
      if (!(error instanceof SessionTranscriptColdError) || error.sessionId !== sessionId) {
        throw error;
      }
      const archive = readSessionColdTranscript(database.db, sessionId);
      if (!archive) {
        throw error;
      }
      return cold(archive);
    }
  });
}

export function readSessionTranscriptMessagePresenceInWorker(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
): boolean {
  return readColdAware(
    database,
    sessionId,
    () => hasSessionTranscriptMessageInDatabase(database, sessionId),
    (archive) => hasSessionColdTranscriptMessage(database, archive),
  );
}

export function readLatestSessionTranscriptAssistantInWorker(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  scope: Pick<ResolvedTranscriptReadScope, "agentId" | "sessionId" | "sessionKey">,
): LatestTranscriptAssistantText | undefined {
  return readColdAware(
    database,
    scope.sessionId,
    () => readLatestAssistantTextFromDatabase(database, scope),
    (archive) => {
      let text: LatestTranscriptAssistantText | undefined;
      findSessionColdTranscriptEvent(
        database,
        archive,
        (event) => {
          const latest = readLatestAssistantMessageEvent(event);
          text = latest && projectAssistantTranscriptText(latest.message, latest.id);
          return Boolean(text);
        },
        {
          indexedMessage: true,
          beforeSeq: resolveSqliteSessionTranscriptReadFence({ database, ...scope })?.beforeRawSeq,
        },
      );
      return text;
    },
  );
}

export function findSessionTranscriptEventInWorker(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  request: SessionTranscriptEventMatchRequest,
): { event: TranscriptEvent } | undefined {
  const { target, match } = request;
  const complete = (result: { event: TranscriptEvent } | undefined) => {
    if (request.diagnostics) {
      request.diagnostics.outcome = result ? "hit" : "miss";
    }
    return result;
  };
  return readColdAware(
    database,
    target.sessionId,
    () => complete(findTranscriptEventMatchingInDatabase(database, request)),
    (archive) => {
      const active = match.kind === "active-assistant" || match.kind === "canvas-widget";
      const matchesVisibleFinal =
        match.kind === "visible-final"
          ? createVisibleAssistantResultEventMatcher(match.runId)
          : undefined;
      return complete(
        findSessionColdTranscriptEvent(
          database,
          archive,
          (event) =>
            (!active || Boolean(target.sessionKey)) &&
            (matchesVisibleFinal
              ? matchesVisibleFinal(event)
              : matchesTranscriptEvent(event, match)),
          { active, diagnostics: request.diagnostics },
        ),
      );
    },
  );
}

export function readLegacyWorkerPromptRepairSnapshot<Plan>(
  database: DatabaseSync,
  sessionId: string,
  sourceStorePath: string,
  isCandidate: (event: unknown) => boolean,
  planner: (rows: Iterable<Pick<SqliteTranscriptStorageRow, "eventJson" | "seq">>) => Plan,
):
  | {
      ok: true;
      snapshot: SqliteTranscriptSnapshotDigest;
      plan: Plan;
      cold: boolean;
    }
  | { ok: false; error: unknown } {
  let iterator:
    | IterableIterator<{ event_json: string | null; navigation_json?: string | null; seq: number }>
    | undefined;
  let planningRows:
    | Generator<Pick<SqliteTranscriptStorageRow, "eventJson" | "seq">, void>
    | undefined;
  const unreadable = new Error("Transcript contains unreadable or malformed rows");
  const parse = (text: string): unknown => {
    try {
      return JSON.parse(text);
    } catch (error) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
      throw unreadable;
    }
  };
  try {
    const compressed = tableHasColumn(database, "transcript_events", "event_zstd");
    const events = getNodeSqliteKysely<DB>(database)
      .selectFrom("transcript_events")
      .where("session_id", "=", sessionId)
      .orderBy("seq", "asc");
    const payloadRows = compressed
      ? events.select([transcriptEventJsonSql(database).as("event_json"), "seq"])
      : events.select(["event_json", "seq"]);
    const candidates = compressed
      ? events.select(["event_json", "navigation_json", "seq"])
      : payloadRows;
    const archive = tableExists(database, "session_transcript_cold_archives")
      ? readSessionColdTranscript(database, sessionId)
      : undefined;
    const coldRows = function* () {
      if (archive) {
        for (const chunk of readVerifiedSessionColdChunks(database, sourceStorePath, archive)) {
          const records = decodeSessionColdRecords(chunk.bytes, chunk.archive);
          try {
            while (true) {
              let next: ReturnType<typeof records.next>;
              try {
                next = records.next();
              } catch {
                throw unreadable;
              }
              if (next.done) {
                break;
              }
              const record = next.value;
              if (record.kind === "event") {
                yield { eventJson: record.row.event_json, seq: record.row.seq };
              }
            }
          } finally {
            records.return(undefined);
          }
        }
      }
    };
    let candidateFound = false;
    if (archive) {
      for (const row of coldRows()) {
        if (isCandidate(parse(row.eventJson))) {
          candidateFound = true;
          break;
        }
      }
    } else {
      iterator = iterateSqliteQuerySync(database, candidates);
      for (const row of iterator) {
        if (typeof row.seq !== "number") {
          throw unreadable;
        }
        let eventJson = row.event_json;
        if (typeof eventJson !== "string") {
          if (typeof row.navigation_json === "string") {
            const metadata = parse(row.navigation_json);
            if (metadata === null) {
              throw unreadable;
            }
            const navigation = isRecord(metadata) ? metadata.navigation : undefined;
            if (
              isRecord(navigation) &&
              (navigation.type !== "message" ||
                (isRecord(navigation.message) && navigation.message.role !== "user"))
            ) {
              continue;
            }
          }
          eventJson =
            executeSqliteQueryTakeFirstSync(database, payloadRows.where("seq", "=", row.seq))
              ?.event_json ?? null;
        }
        if (typeof eventJson !== "string") {
          throw unreadable;
        }
        if (isCandidate(parse(eventJson))) {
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
      iterator = iterateSqliteQuerySync(database, payloadRows);
    }
    const hotRows = function* () {
      if (iterator) {
        for (const row of iterator) {
          if (typeof row.event_json !== "string" || typeof row.seq !== "number") {
            throw unreadable;
          }
          yield { eventJson: row.event_json, seq: row.seq };
        }
      }
    };
    let complete = false;
    const verifiedRows = function* () {
      for (const row of archive ? coldRows() : hotRows()) {
        parse(row.eventJson);
        snapshot = appendSqliteTranscriptSnapshotDigestRow(snapshot, row);
        yield row;
      }
      complete = true;
    };
    planningRows = verifiedRows();
    const plan = planner(planningRows);
    if (!complete) {
      throw new Error("Transcript planner did not consume the complete history");
    }
    return { ok: true, snapshot, plan, cold: Boolean(archive) };
  } catch (error) {
    if (
      error !== unreadable &&
      !(error instanceof SessionColdArchiveError) &&
      !(error instanceof SessionTranscriptColdError) &&
      !(error instanceof Error && "code" in error && error.code === "TRANSCRIPT_CORRUPT")
    ) {
      throw error;
    }
    return { ok: false, error: unreadable };
  } finally {
    try {
      planningRows?.return();
    } finally {
      iterator?.return?.();
    }
  }
}
