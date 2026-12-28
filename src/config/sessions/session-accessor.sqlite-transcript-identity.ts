import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQueryTakeFirstSync,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptMessageAppendOptions } from "./session-accessor.sqlite-contract.js";
import {
  findAssistantTranscriptEventInDatabase,
  readTranscriptEventId,
  readTranscriptEventMessage,
  readTranscriptIdentityByEventId,
} from "./session-accessor.sqlite-read.js";
import { getSessionKysely, type ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { readTranscriptAppendIdentities } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { TranscriptTurnAdmissionConflictError } from "./session-mutation-conflict-error.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import {
  TRANSCRIPT_INSERT_BATCH_SIZE,
  transcriptEventJsonSql,
  type TranscriptIdentityInsertRow,
} from "./transcript-payload.js";

const MAX_BOUNDED_REPLAY_BYTES = 1024 * 1024;

export function createTranscriptIdentityInserter(
  database: OpenClawAgentDatabase,
  sessionId: string,
  ignoreConflicts: boolean,
) {
  const prepare = (count: number) =>
    prepareSqliteQuerySync<readonly TranscriptIdentityInsertRow[]>(database.db, (parameter) =>
      getSessionKysely(database.db)
        .insertInto("transcript_event_identities")
        .values(
          Array.from({ length: count }, (_, index) => ({
            session_id: sessionId,
            event_id: parameter((rows) => rows[index]!.eventId),
            seq: parameter((rows) => rows[index]!.seq),
            event_type: parameter((rows) => rows[index]!.eventType),
            parent_id: parameter((rows) => rows[index]!.parentId),
            message_idempotency_key: parameter((rows) => rows[index]!.messageIdempotencyKey),
            created_at: parameter((rows) => rows[index]!.createdAt),
          })),
        )
        .$if(ignoreConflicts, (query) =>
          query.onConflict((conflict) => conflict.columns(["session_id", "event_id"]).doNothing()),
        ),
    );
  const inserts = new Map<number, ReturnType<typeof prepare>>();
  const batch = (rows: readonly TranscriptIdentityInsertRow[]) => {
    for (let offset = 0; offset < rows.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
      const chunk = rows.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
      let insert = inserts.get(chunk.length);
      if (!insert) {
        insert = prepare(chunk.length);
        inserts.set(chunk.length, insert);
      }
      insert(chunk);
    }
  };
  return Object.assign((row: TranscriptIdentityInsertRow) => batch([row]), { batch });
}

export function readCommittedShellReceipts(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  keys: readonly string[],
): Set<string> {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor?.transcript.complete) {
    const wanted = new Set(keys);
    const found = new Set<string>();
    for (const row of actor.transcript.identities.values()) {
      const key = row.message_idempotency_key;
      if (!key) {
        continue;
      }
      const separator = key.lastIndexOf("/");
      if (separator < 0) {
        continue;
      }
      const owner = key.slice(0, separator);
      if (wanted.has(owner)) {
        found.add(owner);
      }
    }
    return found;
  }
  const seek = prepareSqliteQuerySync<string>(database.db, (parameter) =>
    getSessionKysely(database.db)
      .selectFrom("transcript_event_identities")
      .select("seq")
      .where("session_id", "=", sessionId)
      .where(
        "message_idempotency_key",
        ">=",
        parameter((key) => key + "/0"),
      )
      .where(
        "message_idempotency_key",
        "<",
        parameter((key) => key + "/g"),
      )
      .limit(1),
  );
  return new Set(keys.filter((key) => seek(key).rows.length !== 0));
}

export function readIdempotencyKeyOwner(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  idempotencyKey: string,
): { eventId: string; seq: number } | undefined {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor) {
    const row = [...actor.transcript.identities.values()].findLast(
      (candidate) => candidate.message_idempotency_key === idempotencyKey,
    );
    if (row || actor.transcript.complete) {
      return row ? { eventId: row.event_id, seq: row.seq } : undefined;
    }
  }
  const row = readTranscriptAppendIdentities(database, sessionId, [], [idempotencyKey])[0];
  return row ? { eventId: row.event_id, seq: row.seq } : undefined;
}

function readTranscriptMessageByIdentity(
  database: Pick<OpenClawAgentDatabase, "db">,
  scope: ResolvedTranscriptScope,
  identity: { eventId: string; seq: number },
  boundedKey?: string,
): { messageId: string; message: unknown; timestamp?: string } | undefined {
  const actor = readSessionActorTransactionState(database, scope);
  if (actor?.transcript.payloads.has(identity.seq)) {
    const event = actor.transcript.payloads.get(identity.seq)?.event;
    return {
      messageId: identity.eventId,
      message: isRecord(event) ? event.message : undefined,
      ...readEventTimestamp(event),
    };
  }
  const db = getSessionKysely(database.db);
  if (boundedKey !== undefined) {
    const stored = executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select(transcriptEventReadBytesSql().as("bytes"))
        .where("session_id", "=", scope.sessionId)
        .where("seq", "=", identity.seq),
    );
    if (stored && stored.bytes > MAX_BOUNDED_REPLAY_BYTES) {
      throw new TranscriptTurnAdmissionConflictError(boundedKey);
    }
  }
  const eventRow = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("transcript_events")
      .select(transcriptEventJsonSql(database.db).as("event_json"))
      .where("session_id", "=", scope.sessionId)
      .where("seq", "=", identity.seq),
  );
  if (!eventRow) {
    return undefined;
  }
  // SAFETY: Identity rows are created only for canonical object events; message stays unknown.
  const event = JSON.parse(eventRow.event_json) as { message?: unknown };
  return { messageId: identity.eventId, message: event.message, ...readEventTimestamp(event) };
}

function readEventTimestamp(event: unknown): { timestamp?: string } {
  return isRecord(event) && typeof event.timestamp === "string"
    ? { timestamp: event.timestamp }
    : {};
}

export function readTranscriptMessageByEventId(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
  eventId: string,
): { messageId: string; message: unknown; timestamp?: string } | undefined {
  const identity = readTranscriptIdentityByEventId(database, scope.sessionId, eventId);
  return identity ? readTranscriptMessageByIdentity(database, scope, identity) : undefined;
}

export function readTranscriptEventIdentity(event: unknown) {
  if (!isRecord(event)) {
    return undefined;
  }
  const eventId = typeof event.id === "string" && event.id.trim() ? event.id.trim() : undefined;
  return eventId
    ? {
        eventId,
        eventType: typeof event.type === "string" ? event.type : null,
        parentId: typeof event.parentId === "string" ? event.parentId : null,
        messageIdempotencyKey: readMessageIdempotencyKey(event.message),
      }
    : undefined;
}

export function readTranscriptMessageByScopedIdempotencyKey(
  database: Pick<OpenClawAgentDatabase, "db">,
  scope: ResolvedTranscriptScope,
  idempotencyKey: string,
  lookup: TranscriptMessageAppendOptions<unknown>["idempotencyLookup"],
): { messageId: string; message: unknown; timestamp?: string } | undefined {
  if (lookup !== "scan-assistant") {
    const identity = readIdempotencyKeyOwner(database, scope.sessionId, idempotencyKey);
    return identity
      ? readTranscriptMessageByIdentity(
          database,
          scope,
          identity,
          lookup === "scan-bounded" ? idempotencyKey : undefined,
        )
      : undefined;
  }
  const found = findAssistantTranscriptEventInDatabase(database, scope.sessionId, idempotencyKey);
  if (!found) {
    return undefined;
  }
  const message = readTranscriptEventMessage(found.event);
  return message
    ? {
        messageId: readTranscriptEventId(found.event) ?? idempotencyKey,
        message,
        ...readEventTimestamp(found.event),
      }
    : undefined;
}
