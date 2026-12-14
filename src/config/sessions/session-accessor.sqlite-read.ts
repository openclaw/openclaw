import { createHash } from "node:crypto";
import { parseDateFirstTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  isPendingBackgroundResultMessage,
} from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../../infra/sqlite-number.js";
import { runSqliteReadOperationSync } from "../../infra/sqlite-schema-facts.js";
import {
  assertTransactionUsable,
  runSqliteReadSnapshotSync,
} from "../../infra/sqlite-transaction.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import {
  openOpenClawAgentDatabase,
  type OpenClawAgentDatabase,
} from "../../state/openclaw-agent-db.js";
import type {
  LatestTranscriptAssistantText,
  SessionTranscriptReadScope,
  SessionTranscriptEventRow,
  SessionTranscriptStats,
  TranscriptEvent,
  TranscriptEventReadOptions,
} from "./session-accessor.sqlite-contract.js";
import { readSessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.js";
import type { SessionStateDeleteSnapshot } from "./session-accessor.sqlite-delete-snapshot.types.js";
import { selectResetPlacementFactsSql } from "./session-accessor.sqlite-projection-read.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
  type ResolvedTranscriptReadScope,
} from "./session-accessor.sqlite-scope.js";
import {
  findTranscriptEventInRows,
  readLatestAssistantTextFromDatabase,
  readTranscriptEventAtSeqInTransaction,
  readTranscriptHeaderFromDatabase,
} from "./session-accessor.sqlite-transcript-metadata-read.js";
import { canRebasePreparedAssistantInTransaction } from "./session-accessor.sqlite-transcript-parent.js";
import {
  readTranscriptContextVersionInTransaction,
  readTranscriptMutationStateInTransaction,
} from "./session-accessor.sqlite-transcript-state.js";
import { readTranscriptStatsFromDatabase } from "./session-accessor.sqlite-transcript-stats.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { readHotSessionTranscriptSnapshot } from "./session-cold-storage-state.js";
import type {
  SessionTranscriptMatchDiagnostics,
  SessionTranscriptReadSnapshot,
} from "./session-history-read.types.js";
import {
  isDroppedCompletedAssistantHistoryMessage,
  isVisibleHistoryNonMessageEvent,
} from "./session-history-visibility.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { SessionTranscriptStorageUnavailableError } from "./session-transcript-projection-error.js";
import { assertTranscriptEventReadBudget } from "./session-transcript-read-bytes.js";
import {
  captureSessionTranscriptQuestionAnswers,
  resolveSqliteSessionTranscriptReadFence,
} from "./session-transcript-read-fence.js";
import {
  readTranscriptPayload,
  transcriptEventJsonSql,
  transcriptEventNavigationSql,
  transcriptEventResetNavigationSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";

export { readTranscriptEventAtSeqInTransaction };

export type SqliteTranscriptSnapshotRow = {
  eventJson: string;
  seq: number;
};

export type SqliteTranscriptSnapshotState =
  | { kind: "current"; digest: SqliteTranscriptSnapshotDigest }
  | { kind: "stale" };

export type SqliteTranscriptStorageRow = SqliteTranscriptSnapshotRow & {
  createdAt: number;
};

export function createTranscriptIdentityReader(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
) {
  const actor = readSessionActorTransactionState(database, { sessionId });
  const db = getSessionKysely(database.db);
  let read: ReturnType<typeof prepareRead> | undefined;
  const prepareRead = () =>
    prepareSqliteQuerySync<
      string,
      {
        event_id: string | null;
        parent_id: string | null;
        seq: number | null;
        cold: boolean | number;
      }
    >(database.db, (parameter) =>
      db
        .selectFrom(db.selectNoFrom((eb) => eb.val(sessionId).as("session_id")).as("target"))
        .leftJoin("transcript_event_identities as identity", (join) =>
          join.onRef("identity.session_id", "=", "target.session_id").on(
            "identity.event_id",
            "=",
            parameter((eventId) => eventId),
          ),
        )
        .select(["identity.event_id", "identity.parent_id", "identity.seq"])
        .select((eb) =>
          eb
            .exists(
              eb
                .selectFrom("session_transcript_cold_archives")
                .select("session_id")
                .where("session_id", "=", sessionId),
            )
            .as("cold"),
        ),
    );
  return (eventId: string) => {
    if (actor) {
      if (actor.transcript.coldArchive) {
        throw new SessionTranscriptColdError(sessionId);
      }
      const row = actor.transcript.identities.get(eventId);
      if (row || actor.transcript.complete) {
        return row ? { eventId: row.event_id, parentId: row.parent_id, seq: row.seq } : undefined;
      }
    }
    return runSqliteReadOperationSync(database.db, () => {
      assertTransactionUsable(database.db);
      const row = (read ??= prepareRead())(eventId).rows[0]!;
      assertTransactionUsable(database.db);
      if (row.cold) {
        throw new SessionTranscriptColdError(sessionId);
      }
      return row.event_id !== null && row.seq !== null
        ? { eventId: row.event_id, parentId: row.parent_id, seq: row.seq }
        : undefined;
    });
  };
}

export function readTranscriptIdentityByEventId(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  eventId: string,
): { eventId: string; parentId: string | null; seq: number } | undefined {
  return createTranscriptIdentityReader(database, sessionId)(eventId);
}

export function loadTranscriptEventsSync(scope: SessionTranscriptReadScope): TranscriptEvent[] {
  return loadTranscriptReadSnapshotSync(scope).events;
}

export function loadTranscriptReadSnapshotSync(
  scope: SessionTranscriptReadScope,
  options: { readOnly?: boolean; resolvedScope?: ResolvedTranscriptReadScope } = {},
): SessionTranscriptReadSnapshot {
  const resolved = options.resolvedScope ?? resolveSqliteTranscriptReadScope(scope);
  const read = (database: Pick<OpenClawAgentDatabase, "db" | "path">) =>
    runSqliteReadSnapshotSync(
      database.db,
      () => {
        const fence = resolveSqliteSessionTranscriptReadFence({ database, ...resolved });
        return {
          events: loadTranscriptEventsFromDatabase(database, resolved.sessionId, {
            beforeEventSeq: fence?.beforeRawSeq,
            maxEventBytes: scope.maxEventBytes,
          }),
          version: readTranscriptContextVersionInTransaction(database, resolved.sessionId),
        };
      },
      { databaseLabel: database.path, operationLabel: "session transcript fenced read" },
    );
  const databaseOptions = toDatabaseOptions(resolved);
  if (!options.readOnly) {
    return read(openOpenClawAgentDatabase(databaseOptions));
  }
  const result = withOpenClawAgentDatabaseReadOnly(read, databaseOptions);
  if (!result.found) {
    throw new SessionTranscriptStorageUnavailableError(result.reason);
  }
  return result.value;
}

export function inspectTranscriptEventsSync(scope: SessionTranscriptReadScope): {
  events: TranscriptEvent[];
  snapshot: SessionStateDeleteSnapshot;
} {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteReadSnapshotSync(
        database.db,
        () => ({
          events: readTranscriptSnapshot(database, resolved.sessionId).events,
          snapshot: readSessionStateDeleteSnapshot(database.db, resolved.sessionId),
        }),
        {
          databaseLabel: database.path,
          operationLabel: "session transcript inspection",
        },
      ),
    toDatabaseOptions(resolved),
  );
  if (!result.found) {
    throw new SessionTranscriptStorageUnavailableError(result.reason);
  }
  return result.value;
}

export function validatePreparedAssistantAppendSync(
  scope: SessionTranscriptReadScope,
  preparedParentId: string | null,
  admittedUserId?: string,
): number | null | undefined {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  const questionAnswers = captureSessionTranscriptQuestionAnswers(
    database,
    resolved.sessionId,
    admittedUserId,
  );
  return runSqliteReadSnapshotSync(
    database.db,
    () =>
      canRebasePreparedAssistantInTransaction(
        database,
        resolved.sessionId,
        preparedParentId,
        admittedUserId,
        questionAnswers?.answers,
      )
        ? readTranscriptMutationStateInTransaction(database, resolved.sessionId).updatedAt
        : undefined,
    {
      databaseLabel: database.path,
      operationLabel: "prepared assistant validation",
    },
  );
}

export function loadTranscriptHeaderSync(scope: SessionTranscriptReadScope): unknown {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  return readTranscriptHeaderFromDatabase(database, resolved.sessionId);
}

export function readTranscriptEventAtSeqSync(
  scope: SessionTranscriptReadScope,
  seq: number,
): SessionTranscriptEventRow | undefined {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  return readHotSessionTranscriptSnapshot(database, resolved.sessionId, "checkpoint", () => {
    return readTranscriptEventAtSeqInTransaction(database, resolved.sessionId, seq);
  });
}

export function prepareTranscriptEventReadQuery(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  options: Omit<TranscriptEventReadOptions, "projection"> = {},
) {
  assertTranscriptEventReadBudget(database, sessionId, options);
  return getSessionKysely(database.db)
    .selectFrom("transcript_events")
    .where("session_id", "=", sessionId)
    .$if(options.afterEventSeq !== undefined, (query) =>
      query.where("seq", ">", options.afterEventSeq!),
    )
    .$if(options.beforeEventSeq !== undefined, (query) =>
      query.where("seq", "<", options.beforeEventSeq!),
    );
}

export function loadTranscriptEventsFromDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  options: TranscriptEventReadOptions = {},
): TranscriptEvent[] {
  return readTranscriptEventsFromDatabase(database, sessionId, Array.from, options);
}

function readTranscriptEventsFromDatabase<T>(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  consume: (events: Iterable<TranscriptEvent>) => T,
  options: TranscriptEventReadOptions = {},
): T {
  return readHotSessionTranscriptSnapshot(database, sessionId, "events", () => {
    const rows = iterateSqliteQuerySync(
      database.db,
      prepareTranscriptEventReadQuery(database, sessionId, options)
        .select([
          options.projection === "reset-boundary"
            ? transcriptEventResetNavigationSql(database.db).as("event_json")
            : transcriptEventJsonSql(database.db).as("event_json"),
        ])
        .$if(options.projection === "reset-boundary", (query) =>
          query.select(selectResetPlacementFactsSql(database, sessionId).as("placement_json")),
        )
        .orderBy("seq", "asc"),
    );
    const events = (function* () {
      for (const row of rows) {
        const facts = row.placement_json == null ? undefined : JSON.parse(row.placement_json);
        yield facts?.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE ||
        isPendingBackgroundResultMessage(facts?.message)
          ? facts
          : JSON.parse(row.event_json);
      }
    })();
    try {
      return consume(events);
    } finally {
      events.return();
    }
  });
}

export function readTranscriptSnapshot(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): { events: TranscriptEvent[]; digest: SqliteTranscriptSnapshotDigest } {
  const events: TranscriptEvent[] = [];
  const digest = readTranscriptEventRowsDigest(database, sessionId, (row) => {
    events.push(JSON.parse(row.eventJson) as TranscriptEvent);
  });
  return { events, digest };
}

export function readTranscriptEventRows(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  afterSeq?: number,
): SqliteTranscriptSnapshotRow[] {
  const rows: SqliteTranscriptSnapshotRow[] = [];
  visitTranscriptEventRows(database, sessionId, (row) => rows.push(row), afterSeq);
  return rows;
}

function visitTranscriptEventRows(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  visit: (row: SqliteTranscriptSnapshotRow) => void,
  afterSeq?: number,
): void {
  readHotSessionTranscriptSnapshot(database, sessionId, "raw rows", () => {
    let query = getSessionKysely(database.db)
      .selectFrom("transcript_events")
      .select(["event_json", "event_zstd", "event_utf8_bytes", "seq"])
      .where("session_id", "=", sessionId)
      .orderBy("seq", "asc");
    if (afterSeq !== undefined) {
      query = query.where("seq", ">", afterSeq);
    }
    for (const row of iterateSqliteQuerySync(database.db, query)) {
      visit({ eventJson: readTranscriptPayload(row), seq: sqliteNumber(row.seq) });
    }
  });
}

export type SqliteTranscriptSnapshotDigest = {
  count: number;
  lastSeq: number | null;
  sha256: string;
};

const emptyTranscriptSnapshotDigest: SqliteTranscriptSnapshotDigest = {
  count: 0,
  lastSeq: null,
  sha256: createHash("sha256").update("openclaw-transcript-snapshot-v1").digest("hex"),
};

export function createEmptySqliteTranscriptSnapshotDigest(): SqliteTranscriptSnapshotDigest {
  return { ...emptyTranscriptSnapshotDigest };
}

export function appendSqliteTranscriptSnapshotDigestRow(
  digest: SqliteTranscriptSnapshotDigest,
  row: SqliteTranscriptSnapshotRow,
): SqliteTranscriptSnapshotDigest {
  return {
    count: digest.count + 1,
    lastSeq: row.seq,
    sha256: createHash("sha256")
      .update(JSON.stringify([digest.sha256, digest.count, row.seq, row.eventJson]))
      .digest("hex"),
  };
}

export function readTranscriptEventRowsDigest(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  visit?: (row: SqliteTranscriptSnapshotRow) => void,
): SqliteTranscriptSnapshotDigest {
  let digest = createEmptySqliteTranscriptSnapshotDigest();
  visitTranscriptEventRows(database, sessionId, (row) => {
    digest = appendSqliteTranscriptSnapshotDigestRow(digest, row);
    visit?.(row);
  });
  return digest;
}

export function extendSqliteTranscriptDigest(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  previous: SqliteTranscriptSnapshotDigest,
): SqliteTranscriptSnapshotDigest {
  let digest = previous;
  visitTranscriptEventRows(
    database,
    sessionId,
    (row) => {
      digest = appendSqliteTranscriptSnapshotDigestRow(digest, row);
    },
    previous.lastSeq ?? undefined,
  );
  return digest;
}

export function assertSqliteTranscriptDigestUnchanged(
  database: OpenClawAgentDatabase,
  sessionId: string,
  expected: SqliteTranscriptSnapshotDigest,
): void {
  if (!isSqliteTranscriptDigestUnchanged(database, sessionId, expected)) {
    throw new SqliteTranscriptMutationConflictError(sessionId);
  }
}

export function isSqliteTranscriptDigestUnchanged(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  expected: SqliteTranscriptSnapshotDigest,
): boolean {
  const current = readTranscriptEventRowsDigest(database, sessionId);
  return (
    current.count === expected.count &&
    current.lastSeq === expected.lastSeq &&
    current.sha256 === expected.sha256
  );
}

export function readTranscriptStorageRowsDigest(
  database: OpenClawAgentDatabase,
  sessionId: string,
  visit?: (row: SqliteTranscriptStorageRow) => void,
): SqliteTranscriptSnapshotDigest {
  return readHotSessionTranscriptSnapshot(database, sessionId, "storage rows", () => {
    const hash = createHash("sha256");
    let count = 0;
    let lastSeq: number | null = null;
    const query = getSessionKysely(database.db)
      .selectFrom("transcript_events")
      .select(["created_at", "event_json", "event_zstd", "event_utf8_bytes", "seq"])
      .where("session_id", "=", sessionId)
      .orderBy("seq", "asc");
    for (const row of iterateSqliteQuerySync(database.db, query)) {
      const storageRow = {
        createdAt: sqliteNumber(row.created_at),
        eventJson: readTranscriptPayload(row),
        seq: sqliteNumber(row.seq),
      };
      hash.update(JSON.stringify([storageRow.createdAt, storageRow.eventJson, storageRow.seq]));
      count++;
      lastSeq = storageRow.seq;
      visit?.(storageRow);
    }
    return { count, lastSeq, sha256: hash.digest("hex") };
  });
}

export function readTranscriptStorageRows(
  database: OpenClawAgentDatabase,
  sessionId: string,
): SqliteTranscriptStorageRow[] {
  return readHotSessionTranscriptSnapshot(database, sessionId, "storage rows", () => {
    const rows = executeSqliteQuerySync(
      database.db,
      getSessionKysely(database.db)
        .selectFrom("transcript_events")
        .select(["created_at", "event_json", "event_zstd", "event_utf8_bytes", "seq"])
        .where("session_id", "=", sessionId)
        .orderBy("seq", "asc"),
    ).rows;
    return rows.map((row) => ({
      createdAt: sqliteNumber(row.created_at),
      eventJson: readTranscriptPayload(row),
      seq: sqliteNumber(row.seq),
    }));
  });
}

export function readTranscriptStatsSync(scope: SessionTranscriptReadScope): SessionTranscriptStats {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  return readTranscriptStatsFromDatabase(database, resolved.sessionId);
}

export function loadLatestAssistantText(
  scope: SessionTranscriptReadScope,
): LatestTranscriptAssistantText | undefined {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolved));
  return readLatestAssistantTextFromDatabase(database, resolved);
}

export function findTranscriptEventInDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  match: (event: TranscriptEvent) => boolean,
  navigationMatch?: (event: TranscriptEvent) => boolean,
  {
    malformed = "skip",
    diagnostics,
    afterSeq,
  }: {
    malformed?: "skip" | "throw";
    diagnostics?: SessionTranscriptMatchDiagnostics;
    afterSeq?: number;
  } = {},
): { event: TranscriptEvent } | undefined {
  return readHotSessionTranscriptSnapshot(database, sessionId, "match", () => {
    const events = getSessionKysely(database.db)
      .selectFrom("transcript_events")
      .where("session_id", "=", sessionId);
    const selection = navigationMatch
      ? transcriptEventNavigationSql(database.db)
      : transcriptEventJsonSql(database.db);
    let query = events
      .select(["seq", selection.as("event_json")])
      .select((eb) => eb("navigation_json", "is not", null).as("projected"));
    if (afterSeq !== undefined) {
      query = query.where("seq", ">", afterSeq);
    }
    for (const row of iterateSqliteQuerySync(database.db, query.orderBy("seq", "desc"))) {
      if (diagnostics) {
        diagnostics.rowsVisited++;
        if (row.projected) {
          diagnostics.projectedRows++;
        } else {
          diagnostics.identityRows++;
        }
      }
      const prefilter = row.projected ? navigationMatch : undefined;
      if (prefilter && !findTranscriptEventInRows([row], prefilter)) {
        continue;
      }
      const payload = prefilter
        ? executeSqliteQueryTakeFirstSync(
            database.db,
            events
              .select(transcriptEventJsonSql(database.db).as("event_json"))
              .where("seq", "=", row.seq),
          )
        : row;
      const found = payload && findTranscriptEventInRows([payload], match, malformed);
      if (found) {
        return found;
      }
    }
    return undefined;
  });
}

export function findAssistantTranscriptEventInDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  idempotencyKey?: string,
  afterSeq?: number,
): { event: TranscriptEvent } | undefined {
  const matches = (event: TranscriptEvent) => {
    const message = readTranscriptEventMessage(event);
    return (
      message?.role === "assistant" &&
      (idempotencyKey === undefined || message.idempotencyKey === idempotencyKey)
    );
  };
  return findTranscriptEventInDatabase(database, sessionId, matches, matches, { afterSeq });
}

export function findLatestTranscriptHistoryEventInDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): { event: TranscriptEvent } | undefined {
  return readHotSessionTranscriptSnapshot(database, sessionId, "match", () => {
    const db = getSessionKysely(database.db);
    const rows = executeSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_events as event")
        .innerJoin("session_transcript_active_events as active", (join) =>
          join
            .onRef("active.session_id", "=", "event.session_id")
            .onRef("active.event_seq", "=", "event.seq"),
        )
        .select([
          "active.event_seq",
          transcriptPredicateSql(database.db, "message_role", "event").as("message_role"),
          transcriptPredicateSql(database.db, "navigation_type", "event").as("navigation_type"),
          transcriptPredicateSql(database.db, "navigation_display", "event").as(
            "navigation_display",
          ),
        ])
        .select((eb) =>
          eb
            .or([
              eb("event.navigation_json", "is not", null),
              eb("event.event_json", "is not", null),
            ])
            .as("predicate_available"),
        )
        .where("active.session_id", "=", sessionId)
        .orderBy("active.active_position", "desc"),
    ).rows;
    const readEventAtSeq = (seq: number): TranscriptEvent | undefined => {
      const payload = executeSqliteQueryTakeFirstSync(
        database.db,
        db
          .selectFrom("transcript_events")
          .select(transcriptEventJsonSql(database.db).as("event_json"))
          .where("session_id", "=", sessionId)
          .where("seq", "=", seq),
      );
      if (typeof payload?.event_json !== "string") {
        return undefined;
      }
      return JSON.parse(payload.event_json) as TranscriptEvent;
    };
    const qualifies = (event: TranscriptEvent): boolean => {
      // SAFETY: TranscriptEvent payloads carry their message when they are message rows.
      const message = readTranscriptEventMessage(event);
      if (message !== undefined) {
        return !isDroppedCompletedAssistantHistoryMessage(message);
      }
      const record = asOptionalRecord(event);
      return record !== undefined && isVisibleHistoryNonMessageEvent(record);
    };
    for (const row of rows) {
      if (row.predicate_available) {
        const candidateMessage =
          typeof row.message_role === "string" && row.message_role.length > 0;
        const candidateNonMessage =
          row.navigation_type === "reset" ||
          row.navigation_type === "compaction" ||
          (row.navigation_type === "custom_message" && row.navigation_display === 1);
        if (!candidateMessage && !candidateNonMessage) {
          continue;
        }
      }
      const event = readEventAtSeq(row.event_seq);
      if (event && qualifies(event)) {
        return { event };
      }
    }
    return undefined;
  });
}

export function readTranscriptEventMessage(
  event: TranscriptEvent,
): Record<string, unknown> | undefined {
  return asOptionalRecord(asOptionalRecord(event)?.message);
}

export function readTranscriptEventId(event: TranscriptEvent): string | undefined {
  const id = asOptionalRecord(event)?.id;
  return typeof id === "string" && id.trim() ? id : undefined;
}

export function readEventTimestamp(event: unknown): number | undefined {
  return parseDateFirstTimestampMs(asOptionalRecord(event)?.timestamp);
}
