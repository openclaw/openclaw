import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import {
  jsonLastStringValue,
  jsonNativeFieldsValid,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { chunkItems } from "../../utils/chunk-items.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import {
  resolveHistoryMessageSequence,
  resolveVisibleHistoryProjection,
} from "./session-accessor.sqlite-history-projection.js";
import { readCurrentProjectionSnapshot } from "./session-accessor.sqlite-projection-read.js";
import { readTranscriptEventMessage } from "./session-accessor.sqlite-read.js";
import { resolveVisibleMessagePositions } from "./session-accessor.sqlite-reset-window.js";
import { getSessionKysely, type ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import {
  createTranscriptEntryAnchor,
  stampCommittedTranscriptEntryAnchor,
} from "./session-accessor.sqlite-transcript-anchor.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { assertSessionTranscriptHot } from "./session-cold-storage-state.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { selectSessionTranscriptProjectionReadSelection } from "./session-transcript-projection-rebuild.js";
import {
  iterateTranscriptPayloadRows,
  transcriptEventReadBytesSql,
} from "./session-transcript-read-bytes.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import {
  transcriptEventJsonSql,
  transcriptEventNavigationSql,
  transcriptEventRunIdSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";

const TRANSCRIPT_MIRROR_KEY_QUERY_BATCH_SIZE = 900;
const TRANSCRIPT_MIRROR_RUN_LOOKBACK_EVENTS = 4096;
const IDEMPOTENCY_KEY_TRIM_CHARACTERS =
  " \t\n\r\f\v\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

type TranscriptMirrorFacts = {
  anchorsByIdempotencyKey: Map<string, TranscriptEntryAnchor>;
  existingIdempotencyKeys: Set<string>;
  messagesByIdempotencyKey: Map<string, unknown>;
  sourceEvents?: TranscriptEvent[];
};

function createMirrorReadBudget(maxBytes: number | undefined): (bytes: number) => void {
  let total = 0;
  return (bytes) => {
    total += bytes;
    if (maxBytes !== undefined && total > maxBytes) {
      throw createMirrorReadCapacityError();
    }
  };
}

function createMirrorReadCapacityError(): Error {
  return Object.assign(new Error("Stored transcript mirror messages exceed the read budget"), {
    code: "TRANSCRIPT_MIRROR_READ_TOO_LARGE",
  });
}

function readTranscriptMirrorProjection(database: OpenClawAgentDatabase, sessionId: string) {
  const db = getSessionKysely(database.db);
  const state = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom(
        db
          .selectFrom("transcript_events")
          .select("seq")
          .where("session_id", "=", sessionId)
          .orderBy("seq", "desc")
          .limit(1)
          .as("latest"),
      )
      .leftJoin("session_transcript_index_state as state", (join) =>
        join.on("state.session_id", "=", sessionId),
      )
      .select(["latest.seq", "state.indexed_seq", "state.needs_rebuild"])
      .select((eb) =>
        eb
          .exists(
            eb
              .selectFrom("session_transcript_active_events")
              .select("session_id")
              .where("session_id", "=", sessionId)
              .where("context_eligible", "is", null),
          )
          .as("has_unclassified"),
      ),
  );
  if (!state) {
    return undefined;
  }
  const current = state.needs_rebuild === 0 && state.indexed_seq === state.seq;
  return { current, anchorsReady: current && !state.has_unclassified };
}

export function readTranscriptMirrorFacts(
  database: OpenClawAgentDatabase,
  resolved: ResolvedTranscriptScope,
  params: {
    idempotencyKeys: readonly string[];
    maxMessageBytes?: number;
    activeBranchOnly?: boolean;
    sourceRunId?: string;
  },
): TranscriptMirrorFacts {
  return runSqliteReadSnapshotSync(
    database.db,
    () => {
      assertSessionTranscriptHot(database.db, resolved.sessionId);
      const idempotencyKeys = [...new Set(params.idempotencyKeys)];
      const facts: TranscriptMirrorFacts = {
        anchorsByIdempotencyKey: new Map(),
        existingIdempotencyKeys: new Set(),
        messagesByIdempotencyKey: new Map(),
      };
      if (idempotencyKeys.length === 0 && !params.sourceRunId) {
        return facts;
      }
      const projection = readTranscriptMirrorProjection(database, resolved.sessionId);
      if (!projection) {
        return facts;
      }
      if (!projection.current) {
        if (
          params.maxMessageBytes !== undefined &&
          !params.activeBranchOnly &&
          !params.sourceRunId
        ) {
          readBoundedMirrorFactsWithoutProjection(
            database,
            resolved.sessionId,
            idempotencyKeys,
            params.maxMessageBytes,
            facts,
          );
          return facts;
        }
        return readMirrorFactsWithoutProjection(
          database,
          resolved.sessionId,
          new Set(idempotencyKeys),
          params,
        );
      }

      const db = getSessionKysely(database.db);
      const batches = chunkItems(idempotencyKeys, TRANSCRIPT_MIRROR_KEY_QUERY_BATCH_SIZE);
      if (params.sourceRunId) {
        facts.sourceEvents = [];
        if (batches.length === 0) {
          batches.push([]);
        }
      }
      const accountBytes = createMirrorReadBudget(params.maxMessageBytes);
      const pendingAnchors: Array<{
        idempotencyKey: string;
        anchor: TranscriptEntryAnchor;
        committed: { timestamp: string; message: unknown } | undefined;
      }> = [];
      const payloadBytes = transcriptEventReadBytesSql("event");
      const payload = transcriptEventJsonSql(database.db, "event");
      const events = db
        .selectFrom("transcript_event_identities as identity")
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("identity.session_id", "=", "event.session_id")
            .onRef("identity.seq", "=", "event.seq"),
        )
        .leftJoin("session_transcript_active_events as active", (join) =>
          join
            .onRef("active.session_id", "=", "event.session_id")
            .onRef("active.event_seq", "=", "event.seq"),
        )
        .leftJoin("transcript_rewrite_watermarks as rewrite", (join) =>
          join.onRef("rewrite.session_id", "=", "event.session_id"),
        )
        .select([
          "identity.event_id",
          "identity.message_idempotency_key",
          "event.seq",
          "identity.parent_id",
          payloadBytes.as("payload_bytes"),
          "active.message_position",
          "rewrite.generation",
        ])
        .select((eb) =>
          params.maxMessageBytes === undefined
            ? payload.as("event_json")
            : eb
                .case()
                .when(payloadBytes, "<=", params.maxMessageBytes)
                .then(payload)
                .end()
                .as("event_json"),
        );
      for (const batch of batches) {
        let query = events
          .where("identity.session_id", "=", resolved.sessionId)
          .where("identity.message_idempotency_key", "in", batch)
          .select((eb) => eb.val(0).as("is_source"));
        if (params.activeBranchOnly) {
          query = query.where("active.event_seq", "is not", null);
        }
        const sourceRunId = batch === batches[0] ? params.sourceRunId : undefined;
        if (sourceRunId) {
          const native = jsonNativeFieldsValid(
            database.db,
            transcriptEventNavigationSql(database.db, "event"),
          );
          query = query.unionAll(
            events
              .where("event.session_id", "=", resolved.sessionId)
              .where("active.event_seq", "is not", null)
              .where(transcriptPredicateSql(database.db, "message_role", "event"), "=", "assistant")
              .where("event.seq", ">=", (eb) =>
                eb.fn.coalesce(
                  db
                    .selectFrom("transcript_event_identities")
                    .select("seq")
                    .where("session_id", "=", resolved.sessionId)
                    .where("message_idempotency_key", "=", `${sourceRunId}:user`),
                  eb(
                    db
                      .selectFrom("transcript_events")
                      .select((latest) => latest.fn.max<number>("seq").as("seq"))
                      .where("session_id", "=", resolved.sessionId),
                    "-",
                    TRANSCRIPT_MIRROR_RUN_LOOKBACK_EVENTS - 1,
                  ),
                ),
              )
              .where((eb) =>
                eb.or([
                  eb(transcriptEventRunIdSql(database.db, "event"), "=", sourceRunId),
                  eb.not(native),
                ]),
              )
              .select(
                /* kysely-allow-raw: 2 marks a source row whose run ID JavaScript must check. */
                sql<number>`CASE WHEN ${native} THEN 1 ELSE 2 END`.as("is_source"),
              ),
          );
        }
        const rows = iterateSqliteQuerySync(
          database.db,
          query.orderBy(isPostgresSqlConnection(database.db) ? "seq" : "event.seq", "asc"),
        );
        for (const row of rows) {
          const exceedsBudget =
            params.maxMessageBytes !== undefined && row.payload_bytes > params.maxMessageBytes;
          if (!exceedsBudget) {
            accountBytes(row.payload_bytes);
            if (row.event_json === null) {
              throw new Error("Transcript mirror payload is missing");
            }
          }
          const event =
            // SAFETY: transcriptEventJsonSql reconstructs the stored TranscriptEvent for non-null rows.
            row.event_json === null ? undefined : (JSON.parse(row.event_json) as TranscriptEvent);
          if (row.is_source) {
            if (
              !event ||
              (row.is_source === 2 &&
                readSessionTranscriptRunId(readTranscriptEventMessage(event)) !== sourceRunId)
            ) {
              continue;
            }
            facts.sourceEvents?.push(event);
            continue;
          }
          const message = event && readTranscriptEventMessage(event);
          const idempotencyKey = row.message_idempotency_key;
          if (!idempotencyKey || !row.event_id || !batch.includes(idempotencyKey)) {
            continue;
          }
          facts.existingIdempotencyKeys.add(idempotencyKey);
          const entryAnchor = projection.anchorsReady
            ? createTranscriptEntryAnchor({
                database,
                resolved,
                entryId: row.event_id,
                row,
              })
            : undefined;
          const timestamp = asOptionalRecord(event)?.timestamp;
          if (entryAnchor) {
            pendingAnchors.push({
              idempotencyKey,
              anchor: entryAnchor,
              committed: typeof timestamp === "string" ? { timestamp, message } : undefined,
            });
          }
          if (exceedsBudget) {
            facts.messagesByIdempotencyKey.delete(idempotencyKey);
          } else if (message !== undefined) {
            facts.messagesByIdempotencyKey.set(idempotencyKey, message);
          }
        }
      }
      const stamped = pendingAnchors.some(({ committed }) => committed)
        ? readCurrentProjectionSnapshot(database, resolved, (current) => {
            const visible = resolveVisibleMessagePositions(current);
            const history = resolveVisibleHistoryProjection(current);
            const displaySeqOf = (anchor: TranscriptEntryAnchor) =>
              resolveHistoryMessageSequence(visible, history, anchor.activeMessagePosition);
            return pendingAnchors.map(({ anchor, committed }) =>
              committed
                ? stampCommittedTranscriptEntryAnchor(
                    database,
                    resolved,
                    anchor,
                    committed,
                    displaySeqOf,
                  )
                : anchor,
            );
          })
        : undefined;
      pendingAnchors.forEach(({ idempotencyKey, anchor, committed }, index) => {
        const value =
          stamped?.kind === "value"
            ? stamped.value[index]
            : committed
              ? stampCommittedTranscriptEntryAnchor(database, resolved, anchor, committed, null)
              : anchor;
        if (value) {
          facts.anchorsByIdempotencyKey.set(idempotencyKey, value);
        }
      });
      return facts;
    },
    {
      databaseLabel: database.path,
      operationLabel: "session.transcript.mirror-facts",
    },
  );
}

function readBoundedMirrorFactsWithoutProjection(
  database: OpenClawAgentDatabase,
  sessionId: string,
  idempotencyKeys: readonly string[],
  maxBytes: number,
  facts: TranscriptMirrorFacts,
): void {
  const db = getSessionKysely(database.db);
  const payload = transcriptEventJsonSql(database.db);
  const native = jsonNativeFieldsValid(database.db, payload);
  const key = db.fn<string | null>("trim", [
    jsonLastStringValue(database.db, payload, ["message", "idempotencyKey"]),
    sql.val(IDEMPOTENCY_KEY_TRIM_CHARACTERS),
  ]);
  let remainingBytes = maxBytes;
  const matching = db
    .selectFrom("transcript_events")
    .select([
      "seq",
      key.as("idempotency_key"),
      native.as("native_valid"),
      transcriptEventReadBytesSql().as("payload_bytes"),
    ])
    .where("session_id", "=", sessionId)
    .orderBy("seq", "asc");
  const readMessage = (seq: number) => {
    const stored = readTranscriptEventAtSeqInTransaction(database, sessionId, seq);
    return stored && readTranscriptEventMessage(stored.event);
  };
  const matches: Array<{ seq: number; oversizedKey?: string }> = [];
  for (const batch of chunkItems(idempotencyKeys, TRANSCRIPT_MIRROR_KEY_QUERY_BATCH_SIZE)) {
    const rows = iterateSqliteQuerySync(
      database.db,
      matching.where((eb) => eb.or([eb(key, "in", batch), eb.not(native)])),
    );
    for (const row of rows) {
      let idempotencyKey = row.idempotency_key;
      if (!row.native_valid) {
        if (row.payload_bytes > maxBytes) {
          throw new SessionTranscriptProjectionUnavailableError(sessionId);
        }
        idempotencyKey = readMessageIdempotencyKey(readMessage(row.seq));
      }
      if (!idempotencyKey || !batch.includes(idempotencyKey)) {
        continue;
      }
      if (row.payload_bytes > maxBytes) {
        matches.push({ seq: row.seq, oversizedKey: idempotencyKey });
        continue;
      }
      if (row.payload_bytes > remainingBytes) {
        throw createMirrorReadCapacityError();
      }
      remainingBytes -= row.payload_bytes;
      matches.push({ seq: row.seq });
    }
  }
  const keys = new Set(idempotencyKeys);
  matches.sort((first, second) => first.seq - second.seq);
  for (const { seq, oversizedKey } of matches) {
    if (oversizedKey) {
      facts.existingIdempotencyKeys.add(oversizedKey);
      facts.messagesByIdempotencyKey.delete(oversizedKey);
      continue;
    }
    const message = readMessage(seq);
    const idempotencyKey = readMessageIdempotencyKey(message);
    if (idempotencyKey && keys.has(idempotencyKey)) {
      facts.existingIdempotencyKeys.add(idempotencyKey);
      facts.messagesByIdempotencyKey.set(idempotencyKey, message);
    }
  }
}

function readMirrorFactsWithoutProjection(
  database: OpenClawAgentDatabase,
  sessionId: string,
  candidateKeys: ReadonlySet<string>,
  params: { activeBranchOnly?: boolean; sourceRunId?: string },
): TranscriptMirrorFacts {
  const facts: TranscriptMirrorFacts = {
    anchorsByIdempotencyKey: new Map(),
    existingIdempotencyKeys: new Set(),
    messagesByIdempotencyKey: new Map(),
    ...(params.sourceRunId ? { sourceEvents: [] } : {}),
  };
  const selection =
    params.activeBranchOnly || params.sourceRunId
      ? selectSessionTranscriptProjectionReadSelection(
          iterateTranscriptPayloadRows(database.db, sessionId, (page) =>
            page.select(transcriptEventNavigationSql(database.db).as("event_json")),
          ),
        )
      : undefined;
  const visibleSeqs = selection?.visibleSeqs ? new Set(selection.visibleSeqs) : undefined;
  const rows = iterateTranscriptPayloadRows(database.db, sessionId, (page) =>
    page.select(transcriptEventJsonSql(database.db).as("event_json")),
  );
  for (const row of rows) {
    const visible = !visibleSeqs || visibleSeqs.has(row.seq);
    if (params.activeBranchOnly && !visible) {
      continue;
    }
    // SAFETY: the query above selects the stored TranscriptEvent via transcriptEventJsonSql.
    const event = JSON.parse(row.event_json) as TranscriptEvent;
    const message = readTranscriptEventMessage(event);
    if (
      params.sourceRunId &&
      visible &&
      message?.role === "assistant" &&
      readSessionTranscriptRunId(message) === params.sourceRunId
    ) {
      facts.sourceEvents?.push(event);
    }
    const idempotencyKey = readMessageIdempotencyKey(message);
    if (!idempotencyKey || !candidateKeys.has(idempotencyKey)) {
      continue;
    }
    facts.existingIdempotencyKeys.add(idempotencyKey);
    if (message !== undefined) {
      facts.messagesByIdempotencyKey.set(idempotencyKey, message);
    }
  }
  return facts;
}
