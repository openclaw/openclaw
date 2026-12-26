import type { Expression, ExpressionBuilder, NotNull } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  prepareSqliteQueryIterator,
  prepareSqliteQueryTakeFirstSync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { supportsSqliteSubqueryOrderReuse } from "../../infra/sqlite-native-runtime.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readSqliteFreePageCount } from "../../infra/sqlite-wal-reclamation.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { SESSION_TRANSCRIPT_COLD_CLEANUP_MARKS_TABLE } from "../../state/openclaw-agent-session-transcript-archive-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type {
  SessionColdBatchInput,
  SessionColdCleanupCursor,
  SessionColdCleanupMarkVerdict,
} from "./session-accessor.sqlite-archive-types.js";
import { readSessionStateDeleteSnapshots } from "./session-accessor.sqlite-delete-snapshot.js";
import {
  collectSessionStateIdsForEntry,
  readSessionGenerationIdsForKeys,
} from "./session-accessor.sqlite-references.js";
import { parseSessionEntryJson } from "./session-accessor.sqlite-status.js";
import { readSessionColdNodeProtection } from "./session-cold-storage-eligibility.js";
import { sessionColdArchiveMetadataColumns } from "./session-cold-storage-state.js";
import {
  SESSION_DETACH_BATCH_SIZE,
  type SessionColdBatchOptions,
} from "./session-cold-storage.types.js";
import { matchesDeletedSessionStateKey } from "./session-deleted-state-key.js";
import { collectSessionAdmissionReferences } from "./session-history-eviction-candidates.js";
import { sessionTranscriptIndexNeedsReconcile } from "./session-transcript-index.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import {
  MAX_COMPRESSED_EVENT_BYTES,
  prepareColdTranscriptPayload,
  readTranscriptPayload,
} from "./transcript-payload.js";

export type SessionDetachmentCursor = { archived_at: number; session_key: string };

export function selectArchivedSessionDetachmentCandidates(
  database: Pick<OpenClawAgentDatabase, "db">,
  cutoff: number,
  limit: number,
  cursor?: SessionDetachmentCursor,
) {
  const db = getNodeSqliteKysely<DB>(database.db);
  return executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_nodes")
      .select(["session_key", "current_session_id", "archived_at"])
      .where("archived_at", "is not", null)
      .where("archived_at", "<=", cutoff)
      .$if(cursor !== undefined, (q) =>
        q.where((eb) =>
          eb(
            eb.refTuple("archived_at", "session_key"),
            ">",
            eb.tuple(cursor!.archived_at, cursor!.session_key),
          ),
        ),
      )
      .$narrowType<{ archived_at: NotNull }>()
      .orderBy("archived_at")
      .orderBy("session_key")
      .limit(limit),
  ).rows.map((row) =>
    Object.assign(row, {
      cutoff,
      sessionIds: readSessionGenerationIdsForKeys(database, [row.session_key], {
        exactStoredKeys: true,
      }).toSorted(),
    }),
  );
}

export type SessionDetachmentCandidate = ReturnType<
  typeof selectArchivedSessionDetachmentCandidates
>[number];

export function sessionDetachmentHasAdmission(
  candidate: SessionDetachmentCandidate,
  admissions: Iterable<string>,
): boolean {
  const key = normalizeStoreSessionKey(candidate.session_key);
  for (const identity of admissions) {
    if (normalizeStoreSessionKey(identity) === key || candidate.sessionIds.includes(identity)) {
      return true;
    }
  }
  return false;
}

function hasOldWindow(database: Pick<OpenClawAgentDatabase, "db">, beforeMs: number) {
  return Boolean(
    executeSqliteQueryTakeFirstSync(
      database.db,
      getNodeSqliteKysely<DB>(database.db)
        .selectFrom("session_windows")
        .select("session_id")
        .where("updated_at", "<", beforeMs)
        .where("transcript_updated_at", "<", beforeMs)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("session_transcript_cold_archives as cold")
                .select("cold.session_id")
                .whereRef("cold.session_id", "=", "session_windows.session_id"),
            ),
          ),
        )
        .limit(1),
    ),
  );
}

export function isColdStoreIdle(
  options: SessionColdBatchInput["databaseOptions"],
  input: Pick<SessionColdBatchOptions, "beforeMs" | "deferIdlePageReclamation"> &
    Pick<SessionColdBatchInput, "cleanupIdleFingerprint">,
  assertCurrent: () => void,
) {
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteReadSnapshotSync(
        database.db,
        () => {
          const cleanupIdle =
            input.cleanupIdleFingerprint !== undefined &&
            input.cleanupIdleFingerprint === readSessionColdCleanupFingerprint(database);
          return (
            !isPostgresSqlConnection(database.db) &&
            !executeSqliteQueryTakeFirstSync(
              database.db,
              getNodeSqliteKysely<DB>(database.db)
                .selectFrom("session_transcript_cold_archives")
                .select("session_id")
                .$if(cleanupIdle, (query) => query.where("storage", "!=", "file"))
                .limit(1),
            ) &&
            (input.deferIdlePageReclamation || readSqliteFreePageCount(database.db) === 0) &&
            selectColdWindows(database, input, 1, [], assertCurrent).length === 0
          );
        },
        { databaseLabel: database.path, operationLabel: "cold transcript idle check" },
      ),
    options,
  );
  return result.found && result.value;
}

function selectColdWindows(
  database: Pick<OpenClawAgentDatabase, "db">,
  input: { beforeMs: number; liveSessionKeys?: string[] },
  slots: number,
  excluded: string[],
  assertCurrent?: () => void,
) {
  const db = getNodeSqliteKysely<DB>(database.db);
  if (slots <= 0 || !hasOldWindow(database, input.beforeMs)) {
    return [];
  }
  const candidates: { session_id: string }[] = [];
  const liveKeys = new Set(input.liveSessionKeys);
  const buildWindowsQuery = (protectedIds?: ReadonlySet<string>, busyKeys?: ReadonlySet<string>) =>
    db
      .selectFrom("session_windows as window")
      .select(["window.session_id", "window.session_key"])
      .where("window.updated_at", "<", input.beforeMs)
      .where("window.transcript_updated_at", "<", input.beforeMs)
      .$if(excluded.length > 0, (query) =>
        query.where("window.session_id", "not in", sqliteStringSet(excluded)),
      )
      .$if((protectedIds?.size ?? 0) > 0, (query) =>
        query.where("window.session_id", "not in", sqliteStringSet([...protectedIds!])),
      )
      .$if((busyKeys?.size ?? 0) > 0, (query) =>
        query.where("window.session_key", "not in", sqliteStringSet([...busyKeys!])),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("session_transcript_cold_archives as cold")
              .select("cold.session_id")
              .whereRef("cold.session_id", "=", "window.session_id"),
          ),
        ),
      )
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("session_nodes as node")
            .select("node.session_key")
            .whereRef("node.session_key", "=", "window.session_key")
            .where((nodeEb) =>
              nodeEb.not(
                nodeEb.and([
                  nodeEb("node.entry_valid", "=", -1),
                  nodeEb("node.entry_json", "=", "{}"),
                ]),
              ),
            )
            .where((nodeEb) =>
              nodeEb.not(
                nodeEb.and([
                  nodeEb("node.current_session_id", "=", nodeEb.ref("window.session_id")),
                  nodeEb.or([
                    nodeEb("node.updated_at", ">=", input.beforeMs),
                    nodeEb(
                      nodeEb.fn.coalesce("node.last_activity_at", nodeEb.val(0)),
                      ">=",
                      input.beforeMs,
                    ),
                    nodeEb(
                      nodeEb.fn.coalesce("node.last_interaction_at", nodeEb.val(0)),
                      ">=",
                      input.beforeMs,
                    ),
                  ]),
                ]),
              ),
            ),
        ),
      )
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("transcript_events as event")
            .select("event.seq")
            .whereRef("event.session_id", "=", "window.session_id"),
        ),
      )
      .orderBy("window.transcript_updated_at")
      .orderBy("window.session_id");
  const windows = buildWindowsQuery();
  let protection: ReturnType<typeof readSessionColdNodeProtection> | undefined;
  for (const [offset, pageSize] of [
    [0, 128],
    [128, 256],
  ] as const) {
    const rows = executeSqliteQuerySync(
      database.db,
      windows.limit(pageSize + 1).offset(offset),
    ).rows;
    const page = rows.slice(0, pageSize);
    if (!page.length) {
      return candidates;
    }
    protection = readSessionColdNodeProtection(
      database,
      input.beforeMs,
      liveKeys,
      page.map((row) => row.session_id),
      assertCurrent,
      protection,
    );
    for (const row of page) {
      if (
        !protection.busyKeys.has(row.session_key) &&
        !protection.protectedIds.has(row.session_id)
      ) {
        candidates.push(row);
        if (candidates.length === slots) {
          return candidates;
        }
      }
    }
    if (rows.length <= pageSize) {
      return candidates;
    }
  }
  const { protectedIds, busyKeys } = readSessionColdNodeProtection(
    database,
    input.beforeMs,
    liveKeys,
    undefined,
    assertCurrent,
    protection,
  );
  for (const row of candidates) {
    protectedIds.add(row.session_id);
  }
  const remaining = executeSqliteQuerySync(
    database.db,
    buildWindowsQuery(protectedIds, busyKeys).limit(slots - candidates.length),
  ).rows;
  return [...candidates, ...remaining];
}

export function selectSessionColdBatch(input: SessionColdBatchInput, assertCurrent?: () => void) {
  return withOpenClawAgentDatabaseReadOnly(
    (database) =>
      runSqliteReadSnapshotSync(
        database.db,
        () => {
          const db = getNodeSqliteKysely<DB>(database.db);
          const admissions = collectSessionAdmissionReferences({
            database,
            admissionIdentities: [...input.admissionIdentities, ...input.liveSessionKeys],
          });
          const cooled = new Set(input.cooledSessionIds);
          const externalizations = executeSqliteQuerySync(
            database.db,
            db
              .selectFrom("session_transcript_cold_archives")
              .select(sessionColdArchiveMetadataColumns)
              .where("storage", "=", "sqlite")
              .$if(cooled.size + admissions.size > 0, (query) =>
                query.where("session_id", "not in", sqliteStringSet([...cooled, ...admissions])),
              )
              .orderBy("archived_at")
              .orderBy("session_id")
              .limit(input.maxTranscripts),
          ).rows;
          const candidates = selectColdWindows(
            database,
            input,
            input.maxTranscripts - externalizations.length,
            [...cooled, ...admissions],
            assertCurrent,
          );
          const candidateSnapshots = readSessionStateDeleteSnapshots(
            database.db,
            candidates.map(({ session_id }) => session_id),
          );
          const plans = candidates.flatMap(({ session_id: sessionId }) => {
            const snapshot = candidateSnapshots.get(sessionId);
            return snapshot && snapshot.generation && snapshot.lastSeq !== null
              ? [
                  {
                    databaseOptions: input.databaseOptions,
                    sessionId,
                    snapshot,
                  },
                ]
              : [];
          });
          let freePages = 0;
          if (
            plans.length + externalizations.length === 0 &&
            !isPostgresSqlConnection(database.db)
          ) {
            freePages = readSqliteFreePageCount(database.db);
          }
          const cleanupFingerprint = readSessionColdCleanupFingerprint(database);
          const cleanup: SessionColdCleanupSelection & { cleanupSkipped?: boolean } =
            input.cleanupIdleFingerprint === cleanupFingerprint
              ? {
                  cleanupSessionIds: [],
                  cleanupMarkVerdicts: [],
                  installCleanupMarks: false,
                  cleanupSkipped: true,
                }
              : selectSessionColdCleanupSessions(
                  database,
                  input.maxTranscripts,
                  input.cleanupCursor,
                );
          return {
            textArchives: cleanup.cleanupSkipped
              ? []
              : selectColdArchivesWithoutText(database, input.maxTranscripts, [...cooled]),
            cleanupFingerprint,
            plans,
            externalizations,
            freePages,
            detachCandidates:
              input.detachBeforeMs === undefined
                ? undefined
                : selectArchivedSessionDetachmentCandidates(
                    database,
                    input.detachBeforeMs,
                    SESSION_DETACH_BATCH_SIZE,
                    input.detachCursor,
                  ),
            ...cleanup,
            needsReconcile: plans.some(({ sessionId }) =>
              sessionTranscriptIndexNeedsReconcile(database.db, sessionId),
            ),
          };
        },
        { databaseLabel: database.path, operationLabel: "cold transcript selection" },
      ),
    input.databaseOptions,
  );
}

function selectColdArchivesWithoutText(
  database: Pick<OpenClawAgentDatabase, "db">,
  limit: number,
  excluded: readonly string[],
) {
  return executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<DB>(database.db)
      .selectFrom("session_transcript_cold_archives as cold")
      .innerJoin("session_windows as window", "window.session_id", "cold.session_id")
      .select(sessionColdArchiveMetadataColumns.map((column) => `cold.${column}` as const))
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("session_transcript_cold_text as text")
              .select("text.session_id")
              .whereRef("text.session_id", "=", "cold.session_id"),
          ),
        ),
      )
      .where((eb) => eb.not(matchesDeletedSessionStateKey(eb.ref("window.session_key"))))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("transcript_events as event")
            .select("event.seq")
            .whereRef("event.session_id", "=", "cold.session_id"),
        ),
      )
      .$if(excluded.length > 0, (query) =>
        query.where("cold.session_id", "not in", sqliteStringSet(excluded)),
      )
      .orderBy("window.transcript_updated_at", "desc")
      .orderBy("cold.session_id")
      .limit(limit),
  ).rows;
}

const RETAINED_WITH_NAVIGATION = 1;
export const SESSION_COLD_CLEANUP_RULE_VERSION = 1;
const SESSION_COLD_CLEANUP_MARK_REVERIFY_MS = 7 * 24 * 60 * 60 * 1000;

type SessionColdCleanupSelection = {
  cleanupSessionIds: string[];
  cleanupCursor?: SessionColdCleanupCursor;
  cleanupMarkVerdicts: SessionColdCleanupMarkVerdict[];
  installCleanupMarks: boolean;
};

function projectColdCleanupCandidate(eb: ExpressionBuilder<DB, "transcript_events">) {
  return [
    eb
      .case()
      .when(eb.and([eb("event_json", "is", null), eb("event_zstd", "is", null)]))
      .then(null)
      .when("navigation_json", "is not", null)
      .then(eb.lit(RETAINED_WITH_NAVIGATION))
      .when("event_json", "is", null)
      .then(eb.ref("event_zstd"))
      .when(eb(eb.fn<number>("octet_length", ["event_json"]), ">", MAX_COMPRESSED_EVENT_BYTES))
      .then(null)
      .when("seq", "=", 0)
      .then(eb.ref("event_json"))
      .when(eb.fn<number>("glob", [eb.val("*\\u*"), "event_json"]), "=", 0)
      .then(eb.ref("event_json"))
      .end()
      .as("candidate"),
    eb
      .case()
      .when(eb.and([eb("event_json", "is", null), eb("navigation_json", "is", null)]))
      .then(eb.ref("event_utf8_bytes"))
      .end()
      .as("event_utf8_bytes"),
  ];
}

function readSessionColdCleanupFingerprint(database: Pick<OpenClawAgentDatabase, "db">): string {
  const row = executeSqliteQuerySync(
    database.db,
    getNodeSqliteKysely<DB>(database.db)
      .selectFrom("session_transcript_cold_archives")
      .where("storage", "=", "file")
      .select(({ fn }) => [
        fn.countAll<number | bigint | string>().as("count"),
        fn.max<number | bigint | string | null>("archived_at").as("archivedAt"),
      ]),
  ).rows[0];
  return `${row?.count ?? 0}:${row?.archivedAt ?? ""}`;
}

function selectSessionColdCleanupSessions(
  database: Pick<OpenClawAgentDatabase, "db">,
  limit: number,
  cursor?: SessionColdCleanupCursor,
): SessionColdCleanupSelection {
  const db = getNodeSqliteKysely<DB>(database.db);
  const postgres = isPostgresSqlConnection(database.db);
  const marks = !postgres && tableExists(database.db, SESSION_TRANSCRIPT_COLD_CLEANUP_MARKS_TABLE);
  const now = Date.now();
  const filterCleanupPage = !postgres && supportsSqliteSubqueryOrderReuse();
  const eventPage = (
    sessionId: string | Expression<string>,
    afterSeq: number | Expression<number>,
    rows: number | Expression<number>,
  ) =>
    db
      .selectFrom("transcript_events")
      .where("session_id", "=", sessionId)
      .where("seq", ">", afterSeq)
      .orderBy("seq")
      .limit(rows)
      .select("seq");
  type Page = { sessionId: string; afterSeq: number; remainingRows: number };
  const prepareCandidates = () =>
    prepareSqliteQueryIterator<
      Page,
      {
        seq: number;
        candidate: string | Uint8Array | typeof RETAINED_WITH_NAVIGATION | null;
        event_utf8_bytes: number | null;
      }
    >(database.db, (parameter) => {
      const page = eventPage(
        parameter((p) => p.sessionId),
        parameter((p) => p.afterSeq),
        parameter((p) => p.remainingRows),
      );
      return db
        .selectFrom(page.select(projectColdCleanupCandidate).as("page"))
        .selectAll()
        .where("candidate", "is not", null)
        .orderBy("seq");
    });
  const prepareSpan = (bounded: boolean) =>
    prepareSqliteQueryTakeFirstSync<
      Page & { through?: number },
      { count: number | bigint; lastSeq: number | null }
    >(database.db, (parameter) => {
      const page = eventPage(
        parameter((p) => p.sessionId),
        parameter((p) => p.afterSeq),
        parameter((p) => p.remainingRows),
      );
      const scanned = bounded
        ? page.where(
            "seq",
            "<=",
            parameter((p) => p.through!),
          )
        : page;
      return db
        .selectFrom(scanned.as("scanned"))
        .select(({ fn }) => [
          fn.countAll<number | bigint>().as("count"),
          fn.max<number | null>("seq").as("lastSeq"),
        ]);
    });
  let readCandidates: ReturnType<typeof prepareCandidates> | undefined;
  let fullSpan: ReturnType<typeof prepareSpan> | undefined;
  let partialSpan: ReturnType<typeof prepareSpan> | undefined;
  const pending: string[] = [];
  const cleanupMarkVerdicts: SessionColdCleanupMarkVerdict[] = [];
  let installCleanupMarks = false;
  let remainingRows = 65_536;
  let cleanupCursor: SessionColdCleanupCursor | undefined;
  let archives = 0;
  for (const cold of iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_transcript_cold_archives as cold")
      .$if(marks, (query) =>
        query
          .leftJoin(
            "session_transcript_cold_cleanup_marks as mark",
            "mark.session_id",
            "cold.session_id",
          )
          .select(["mark.epoch as markEpoch"])
          .select((eb) =>
            eb
              .case()
              .when(
                eb.and([
                  eb("mark.verified_rule", "=", SESSION_COLD_CLEANUP_RULE_VERSION),
                  eb("mark.archive_sha256", "=", eb.ref("cold.archive_sha256")),
                  eb("mark.archived_at", "=", eb.ref("cold.archived_at")),
                  eb("mark.verified_at", "is not", null),
                  eb("mark.verified_at", "<=", now),
                  eb("mark.verified_at", ">", now - SESSION_COLD_CLEANUP_MARK_REVERIFY_MS),
                ]),
              )
              .then(
                eb(
                  eb.fn.coalesce(
                    eb
                      .selectFrom("transcript_events")
                      .select(({ fn }) => fn.max<number | null>("seq").as("maxSeq"))
                      .whereRef("transcript_events.session_id", "=", "cold.session_id"),
                    eb.val(-1),
                  ),
                  "=",
                  eb.ref("mark.verified_max_seq"),
                ),
              )
              .else(false)
              .end()
              .as("verifiedClean"),
          ),
      )
      .select(["cold.session_id", "cold.archive_sha256", "cold.archived_at"])
      .where("cold.storage", "=", "file")
      .$if(cursor !== undefined, (query) =>
        query.where(
          "cold.session_id",
          cursor?.afterSeq === undefined ? ">" : ">=",
          cursor!.sessionId,
        ),
      )
      .select((eb) =>
        eb
          .or([
            eb.exists(
              eb
                .selectFrom("session_transcript_cold_archive_chunks as chunk")
                .select("chunk.chunk_index")
                .whereRef("chunk.session_id", "=", "cold.session_id")
                .where("chunk.archive_blob", "is not", null),
            ),
          ])
          .as("hasCleanup"),
      )
      .orderBy("cold.session_id")
      .limit(limit),
  )) {
    archives++;
    cleanupCursor = { sessionId: cold.session_id };
    let needsCleanup = Boolean(cold.hasCleanup);
    if (!needsCleanup) {
      const sessionId = cold.session_id;
      const afterSeq = cursor?.sessionId === sessionId ? (cursor.afterSeq ?? -1) : -1;
      if (afterSeq === -1 && Boolean(cold.verifiedClean)) {
        continue;
      }
      const rows = filterCleanupPage
        ? (readCandidates ??= prepareCandidates())({ sessionId, afterSeq, remainingRows })
        : iterateSqliteQuerySync(
            database.db,
            eventPage(sessionId, afterSeq, remainingRows)
              .select(["event_json", "event_zstd", "event_utf8_bytes"])
              .select((eb) => eb("navigation_json", "is not", null).as("hasNavigation")),
          );
      let scannedRows = 0;
      for (const row of rows) {
        scannedRows++;
        cleanupCursor.afterSeq = row.seq;
        const candidate = "candidate" in row ? row.candidate : (row.event_json ?? row.event_zstd);
        if (candidate === null) {
          continue;
        }
        if (
          candidate === RETAINED_WITH_NAVIGATION ||
          ("hasNavigation" in row && row.hasNavigation) ||
          prepareColdTranscriptPayload(
            database.db,
            typeof candidate === "string"
              ? candidate
              : readTranscriptPayload({
                  event_json: null,
                  event_zstd: candidate,
                  event_utf8_bytes: row.event_utf8_bytes,
                }),
          ).navigation_json !== null
        ) {
          needsCleanup = true;
          break;
        }
      }
      if (filterCleanupPage) {
        const through = needsCleanup ? cleanupCursor.afterSeq : undefined;
        const readSpan =
          through === undefined
            ? (fullSpan ??= prepareSpan(false))
            : (partialSpan ??= prepareSpan(true));
        const span = readSpan({ sessionId, afterSeq, remainingRows, through })!;
        scannedRows = Number(span.count);
        if (span.lastSeq !== null) {
          cleanupCursor.afterSeq = span.lastSeq;
        }
      }
      remainingRows -= scannedRows;
      const scannedMaxSeq = cleanupCursor.afterSeq ?? -1;
      if (
        !postgres &&
        afterSeq === -1 &&
        !needsCleanup &&
        (remainingRows > 0 || scannedMaxSeq === readSessionColdMaxSeq(database, sessionId))
      ) {
        if (marks) {
          cleanupMarkVerdicts.push({
            sessionId,
            archiveSha256: cold.archive_sha256,
            archivedAt: cold.archived_at,
            maxSeq: scannedMaxSeq,
            observedEpoch: cold.markEpoch ?? null,
          });
        } else {
          installCleanupMarks = true;
        }
      }
    }
    if (needsCleanup) {
      pending.push(cold.session_id);
    }
    if (remainingRows === 0) {
      return {
        cleanupSessionIds: pending,
        cleanupCursor,
        cleanupMarkVerdicts,
        installCleanupMarks,
      };
    }
    cleanupCursor = { sessionId: cold.session_id };
  }
  return {
    cleanupSessionIds: pending,
    cleanupCursor: archives === limit ? cleanupCursor : undefined,
    cleanupMarkVerdicts,
    installCleanupMarks,
  };
}

function readSessionColdMaxSeq(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): number {
  return (
    executeSqliteQueryTakeFirstSync(
      database.db,
      getNodeSqliteKysely<DB>(database.db)
        .selectFrom("transcript_events")
        .select(({ fn }) => fn.max<number | null>("seq").as("maxSeq"))
        .where("session_id", "=", sessionId),
    )?.maxSeq ?? -1
  );
}

export function readSessionAdmissionProtectionKeys(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionIds: readonly string[],
  assertCurrent?: () => void,
): Set<string> {
  const selected = new Set(sessionIds);
  const keys = new Set<string>();
  if (selected.size === 0) {
    return keys;
  }
  const selectedIds = [...selected];
  const postgres = isPostgresSqlConnection(database.db);
  const db = getNodeSqliteKysely<DB>(database.db);
  for (const row of iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_nodes")
      .select(["session_key", "current_session_id"])
      .select((eb) =>
        eb
          .case()
          .when(eb.and([eb("entry_valid", "=", 1), eb("has_optional_references", "=", 0)]))
          .then(null)
          .else(eb.ref("entry_json"))
          .end()
          .as("entry_json"),
      )
      .where((eb) => {
        const firstCode = eb.fn<number>(postgres ? "ascii" : "unicode", ["current_session_id"]);
        const lastCode = eb.fn<number>(postgres ? "ascii" : "unicode", [
          postgres
            ? eb.fn<string>("right", ["current_session_id", eb.val(1)])
            : eb.fn<string>("substr", ["current_session_id", eb.val(-1), eb.val(1)]),
        ]);
        return eb.or([
          eb("entry_valid", "!=", 1),
          eb("has_optional_references", "!=", 0),
          eb("current_session_id", "in", sqliteStringSet(selectedIds)),
          eb(firstCode, "<=", 32),
          eb(firstCode, ">=", 160),
          eb(lastCode, "<=", 32),
          eb(lastCode, ">=", 160),
        ]);
      }),
  )) {
    assertCurrent?.();
    const entry =
      row.entry_json === null
        ? null
        : parseSessionEntryJson({ ...row, entry_json: row.entry_json });
    if (
      selected.has(row.current_session_id) ||
      (row.entry_json === null && selected.has(row.current_session_id.trim())) ||
      (entry && collectSessionStateIdsForEntry(entry).some((id) => selected.has(id)))
    ) {
      keys.add(normalizeStoreSessionKey(row.session_key));
    }
  }
  for (const row of iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("session_windows")
      .select("session_key")
      .where("session_id", "in", sqliteStringSet(selectedIds)),
  )) {
    assertCurrent?.();
    keys.add(normalizeStoreSessionKey(row.session_key));
  }
  return keys;
}
