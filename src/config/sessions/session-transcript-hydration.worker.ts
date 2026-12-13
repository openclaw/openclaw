import { expectDefined } from "@openclaw/normalization-core";
import type { WorkerTaskControl } from "@openclaw/worker-runtime/worker";
import { sql, type Expression } from "kysely";
import { beginEngineStoreReadSnapshot } from "../../infra/database-engine/adapters.js";
import { jsonArrayElements } from "../../infra/database-engine/json-values.js";
import { engineTextByteSliceSql } from "../../infra/database-engine/text-bytes.js";
import {
  executeSqliteQuerySync,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { sqlitePrimaryResultCode } from "../../infra/sqlite-error-diagnostics.js";
import { SqliteJsonlReadBudgetExceededError } from "../../infra/sqlite-jsonl-budget-error.js";
import { assertSqliteJsonlReadBudget } from "../../infra/sqlite-jsonl-budget.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { assertOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import { classifyOpenClawAgentDatabaseReadError } from "../../state/openclaw-agent-db-read-error.js";
import { openOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly.js";
import { selectConversationRowsFromDatabase } from "./session-accessor.sqlite-conversation-read.js";
import {
  readSessionEntryRow,
  readSessionKeyBySessionIdInDatabase,
} from "./session-accessor.sqlite-entry-read.js";
import { prepareTranscriptEventReadQuery } from "./session-accessor.sqlite-read.js";
import { toDatabaseOptions } from "./session-accessor.sqlite-scope-helpers.js";
import { readTranscriptContextStateInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { iterateSessionColdRecords } from "./session-cold-storage-chunks.js";
import { createSessionColdPayloadReader } from "./session-cold-storage-payload-read.js";
import type { SessionCompactionPreparation } from "./session-history-read.types.js";
import { sessionHistoryCleanupError } from "./session-history-worker-errors.js";
import {
  createSessionTranscriptHydrationStream,
  SESSION_TRANSCRIPT_SLICE_BYTES as SLICE_BYTES,
  type SessionTranscriptHydrationConsumer,
} from "./session-transcript-hydration-stream.js";
import type { SessionTranscriptStreamedBoundedResult } from "./session-transcript-hydration.types.js";
import { SessionTranscriptStorageUnavailableError } from "./session-transcript-projection-error.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import type {
  SessionHistoryWorkerInput,
  SessionTranscriptHydrationWorkerResult,
} from "./session-transcript-worker.types.js";
import {
  MAX_COMPRESSED_EVENT_BYTES,
  readTranscriptStorageEncoding,
  transcriptEventJsonSql,
} from "./transcript-payload.js";
export type { SessionTranscriptHydrationConsumer } from "./session-transcript-hydration-stream.js";

/** Read the compaction owner's session facts inside the transcript's own read snapshot. */
export function readSessionCompactionPreparation(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db">,
  request: Pick<
    Extract<SessionHistoryWorkerInput, { kind: "transcript-hydration" }>,
    "database" | "resolvedScope" | "target"
  >,
): SessionCompactionPreparation {
  const requestedKey = request.target.sessionKey ?? "";
  const sessionKey =
    readSessionKeyBySessionIdInDatabase(database, request.resolvedScope.sessionId) ?? requestedKey;
  const sessionTarget = {
    agentId: request.resolvedScope.agentId,
    sessionId: request.resolvedScope.sessionId,
    sessionKey,
    storePath: request.database.path,
  };
  const entry = readSessionEntryRow(database, requestedKey)?.entry;
  const runtimeEntry =
    requestedKey === sessionKey ? entry : readSessionEntryRow(database, sessionKey)?.entry;
  const [primaryConversation] = selectConversationRowsFromDatabase(database, {
    primarySession: { sessionId: sessionTarget.sessionId, sessionKey: requestedKey },
  });
  return { sessionTarget, entry, runtimeEntry, primaryConversation };
}

/** One task owns its snapshot through every consumed frame and native cleanup. */
export async function streamSessionTranscriptHydration(
  request: Extract<SessionHistoryWorkerInput, { kind: "transcript-hydration" }>,
  consume: SessionTranscriptHydrationConsumer,
  control: WorkerTaskControl,
  select?: (
    database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  ) =>
    | Omit<SessionTranscriptStreamedBoundedResult, "kind" | "eventCount">
    | { sequences: number[] },
  maxMaterializedBytes?: number,
  localRecords?: {
    byteLimit: number;
    replay?: (
      read: (sequences: number[], consume: SessionTranscriptHydrationConsumer) => Promise<void>,
    ) => Promise<void>;
  },
): Promise<Exclude<SessionTranscriptHydrationWorkerResult, { kind: "bounded" }>> {
  return await control.runNativeSection(async () => {
    const opened = openOpenClawAgentDatabaseReadOnly(toDatabaseOptions(request.resolvedScope));
    if (!opened.found) {
      throw new SessionTranscriptStorageUnavailableError(opened.reason);
    }
    const { database } = opened;
    let snapshot: ReturnType<typeof beginEngineStoreReadSnapshot> | undefined;
    let outcome:
      | { value: Exclude<SessionTranscriptHydrationWorkerResult, { kind: "bounded" }> }
      | { error: unknown };
    try {
      if (request.expectedIdentity) {
        assertOpenClawAgentDatabaseIdentity(database, request.expectedIdentity);
      }
      snapshot = beginEngineStoreReadSnapshot(database.db);
      const fence = resolveSqliteSessionTranscriptReadFence({ database, ...request.resolvedScope });
      const { version, coldArchive } = readTranscriptContextStateInTransaction(
        database,
        request.resolvedScope.sessionId,
      );
      const encoding = coldArchive ? "UTF-8" : readTranscriptStorageEncoding(database.db);
      const selected = select?.(database);
      const selectedSequences = selected ? new Set(selected.sequences) : undefined;
      let source = prepareTranscriptEventReadQuery(database, request.resolvedScope.sessionId, {
        ...request.target,
        beforeEventSeq: fence?.beforeRawSeq,
      });
      if (selected) {
        // One binding keeps complete compaction windows below the parameter limit.
        source = source.where(
          "seq",
          "in",
          /* kysely-allow-raw: selected numeric sequences are bound as JSON on both engines. */
          sql<number>`(SELECT CAST(value AS BIGINT) FROM ${jsonArrayElements(database.db, sql.val(JSON.stringify(selected.sequences)))})`,
        );
      }
      if (maxMaterializedBytes !== undefined) {
        if (coldArchive) {
          throw new SqliteJsonlReadBudgetExceededError(
            "Cold transcript preparation requires streamed host hydration",
          );
        }
        // Some consumers accumulate decoded rows: admit their exact cohort in this snapshot.
        assertSqliteJsonlReadBudget(
          database.db,
          source.select(["event_json", "event_utf8_bytes"]).as("events"),
          maxMaterializedBytes,
          "Compaction materialized preparation byte limit",
        );
      }
      const eventSlice = (offset: number | Expression<number>, length = SLICE_BYTES) =>
        engineTextByteSliceSql(database.db, transcriptEventJsonSql(database.db), offset, length);
      const localRecordBytes = !isPostgresSqlConnection(database.db)
        ? localRecords?.byteLimit
        : undefined;
      const rowQuery = source
        .select((eb) => [
          "seq",
          eb
            .case()
            .when(
              eb.and([
                eb("event_json", "is", null),
                eb("event_utf8_bytes", ">=", encoding === "UTF-8" ? SLICE_BYTES : SLICE_BYTES / 2),
              ]),
            )
            .then(null)
            .else(
              eventSlice(1, localRecordBytes === undefined ? SLICE_BYTES : localRecordBytes + 1),
            )
            .end()
            .as("data"),
        ])
        .orderBy("seq", "asc");
      const readPart = prepareSqliteQueryTakeFirstSync<
        { seq: number; offset: number },
        { data: Uint8Array }
      >(database.db, (parameter) =>
        source.select(eventSlice(parameter((value) => value.offset)).as("data")).where(
          "seq",
          "=",
          parameter((value) => value.seq),
        ),
      );
      // Compressed records are bounded; identity TEXT must retain native slicing for giant imports.
      const readCompressed = prepareSqliteQueryTakeFirstSync<number, { data: Uint8Array }>(
        database.db,
        (parameter) =>
          source.select(eventSlice(1, MAX_COMPRESSED_EVENT_BYTES * 2).as("data")).where(
            "seq",
            "=",
            parameter((seq) => seq),
          ),
      );
      const readRow = localRecords?.replay
        ? prepareSqliteQueryTakeFirstSync<number, { seq: number; data: Uint8Array | null }>(
            database.db,
            (parameter) =>
              rowQuery.where(
                "seq",
                "=",
                parameter((seq) => seq),
              ),
          )
        : undefined;
      let readColdReplayPayload: ReturnType<typeof createSessionColdPayloadReader>;
      function* readRows(replaySequences?: number[]): Generator<{
        seq: number;
        data: Uint8Array | null;
        complete?: Uint8Array;
      }> {
        if (coldArchive) {
          if (replaySequences) {
            const readPayload = (readColdReplayPayload ??= expectDefined(
              createSessionColdPayloadReader(database, request.resolvedScope.sessionId),
              "replayed cold transcript snapshot",
            ));
            for (const seq of replaySequences.toSorted((a, b) => b - a)) {
              control.throwIfCancelled();
              yield { seq, data: null, complete: Buffer.from(readPayload(seq), "utf8") };
            }
            return;
          }
          const limit = request.target.maxEventBytes;
          const budget =
            limit !== undefined && Number.isFinite(limit) && limit >= 0
              ? Math.floor(limit)
              : undefined;
          let bytes = 0;
          let separator = 0;
          for (const record of iterateSessionColdRecords(database.db, database.path, coldArchive)) {
            control.throwIfCancelled();
            if (record.kind !== "event" || (fence && record.row.seq >= fence.beforeRawSeq)) {
              continue;
            }
            if (budget !== undefined) {
              bytes += Buffer.byteLength(record.row.event_json, "utf8") + separator;
              separator = 1;
              if (bytes > budget) {
                throw new SqliteJsonlReadBudgetExceededError(
                  `Trajectory transcript store is too large to export (at least ${bytes} bytes; limit ${budget})`,
                );
              }
            }
            if (
              selectedSequences
                ? selectedSequences.has(record.row.seq)
                : request.afterSeq === undefined || record.row.seq > request.afterSeq
            ) {
              yield {
                seq: record.row.seq,
                data: null,
                complete: Buffer.from(record.row.event_json, "utf8"),
              };
            }
          }
          return;
        }
        if (replaySequences && readRow) {
          for (const seq of replaySequences) {
            yield expectDefined(readRow(seq), "replayed transcript snapshot row");
          }
          return;
        }
        if (!isPostgresSqlConnection(database.db)) {
          control.throwIfCancelled();
          const afterSeq = selected ? undefined : request.afterSeq;
          yield* iterateSqliteQuerySync(
            database.db,
            afterSeq === undefined ? rowQuery : rowQuery.where("seq", ">", afterSeq),
          );
          return;
        }
        // Budget initial slices before loading payloads; tiny events can share a bridge trip.
        const PAGE_BYTES = 4 * 1024 * 1024;
        const ROW_BYTES = 64;
        const METADATA_ROWS = PAGE_BYTES / ROW_BYTES;
        const initialRows = Math.floor(PAGE_BYTES / (SLICE_BYTES + ROW_BYTES));
        // Short histories stay one trip; this first page fits even if every slice is full.
        const initial = executeSqliteQuerySync(
          database.db,
          (selected || request.afterSeq === undefined
            ? rowQuery
            : rowQuery.where("seq", ">", request.afterSeq)
          ).limit(initialRows),
        ).rows;
        yield* initial;
        if (initial.length < initialRows) {
          return;
        }
        const readMetadata = prepareSqliteQuerySync<number, { seq: number; slice_bytes: number }>(
          database.db,
          (parameter) =>
            source
              .where(
                "seq",
                ">",
                parameter((seq) => seq),
              )
              .select("seq")
              .select((eb) =>
                eb
                  .fn<number>("least", [
                    eb.fn.coalesce(transcriptEventReadBytesSql(), eb.val(SLICE_BYTES)),
                    eb.val(SLICE_BYTES),
                  ])
                  .as("slice_bytes"),
              )
              .orderBy("seq", "asc")
              // Empty events still cost bookkeeping and must not create an unbounded row array.
              .limit(METADATA_ROWS),
        );
        const readPage = prepareSqliteQuerySync<
          { firstSeq: number; lastSeq: number },
          { seq: number; data: Uint8Array | null }
        >(database.db, (parameter) =>
          rowQuery
            .where(
              "seq",
              ">=",
              parameter((page) => page.firstSeq),
            )
            .where(
              "seq",
              "<=",
              parameter((page) => page.lastSeq),
            ),
        );
        let afterSeq = expectDefined(initial.at(-1), "initial transcript page").seq;
        for (;;) {
          control.throwIfCancelled();
          const metadata = readMetadata(afterSeq).rows;
          // Retain this bounded lookahead so large events do not repeatedly scan the same tail.
          for (let start = 0; start < metadata.length;) {
            let end = start + 1;
            let bytes = metadata[start]!.slice_bytes + ROW_BYTES;
            while (
              end < metadata.length &&
              bytes + metadata[end]!.slice_bytes + ROW_BYTES <= PAGE_BYTES
            ) {
              bytes += metadata[end]!.slice_bytes + ROW_BYTES;
              end++;
            }
            control.throwIfCancelled();
            yield* readPage({ firstSeq: metadata[start]!.seq, lastSeq: metadata[end - 1]!.seq })
              .rows;
            start = end;
          }
          if (metadata.length < METADATA_ROWS) {
            return;
          }
          afterSeq = expectDefined(metadata.at(-1), "transcript metadata page").seq;
        }
      }
      const emitRows = async (
        receive: SessionTranscriptHydrationConsumer,
        sequences?: number[],
      ) => {
        const stream = createSessionTranscriptHydrationStream(encoding, receive, control);
        for (const row of readRows(sequences)) {
          if (localRecordBytes !== undefined && row.data !== null) {
            const pending = stream.writeFrame({ data: row.data, endOfEvent: true, seq: row.seq });
            if (pending) {
              await pending;
            }
            continue;
          }
          const initial =
            row.complete ??
            row.data ??
            expectDefined(readCompressed(row.seq), "compressed transcript snapshot row").data;
          for (let offset = 1; ; offset += SLICE_BYTES) {
            control.throwIfCancelled();
            // A shared subarray would clone the entire event or detach later slices on transfer.
            const owned =
              row.data === null
                ? Uint8Array.from(initial.subarray(offset - 1, offset - 1 + SLICE_BYTES))
                : undefined;
            const data =
              owned ??
              (offset === 1
                ? initial
                : expectDefined(readPart({ seq: row.seq, offset }), "transcript snapshot row")
                    .data);
            const endOfEvent = data.byteLength < SLICE_BYTES;
            const pending = stream.writeFrame(
              {
                data,
                endOfEvent,
                ...((selected || request.includeEventJson) && endOfEvent ? { seq: row.seq } : {}),
              },
              owned?.buffer,
            );
            if (pending) {
              await pending;
            }
            if (endOfEvent) {
              break;
            }
          }
        }
        return stream.finish();
      };
      const eventCount = await emitRows(consume);
      if (localRecords?.replay) {
        await localRecords.replay(async (sequences, receive) => {
          if (sequences.length) {
            await emitRows(receive, sequences);
          }
        });
      }
      outcome = {
        value:
          selected && "snapshot" in selected
            ? { kind: "streamed-bounded", ...selected, eventCount }
            : { kind: "full", version, eventCount },
      };
    } catch (error) {
      outcome = {
        error:
          sqlitePrimaryResultCode(error) === 1
            ? classifyOpenClawAgentDatabaseReadError(database.db, error)
            : error,
      };
    }
    try {
      try {
        snapshot?.close();
      } finally {
        database.close();
      }
    } catch (cleanupError) {
      throw "error" in outcome
        ? sessionHistoryCleanupError(outcome.error, cleanupError, "database close")
        : cleanupError;
    }
    if ("error" in outcome) {
      throw outcome.error;
    }
    return outcome.value;
  });
}
