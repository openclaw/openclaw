import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { coerceRequiredSqliteNumber as sqliteNumber } from "../../infra/sqlite-number.js";
import { runSqliteReadOperationSync } from "../../infra/sqlite-schema-facts.js";
import {
  assertTransactionUsable,
  runSqliteReadSnapshotSync,
} from "../../infra/sqlite-transaction.js";
import { isTranscriptOnlyOpenClawAssistantModel } from "../../shared/transcript-only-openclaw-assistant.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type {
  LatestTranscriptAssistantMessage,
  LatestTranscriptAssistantText,
  SessionTranscriptEventRow,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import type { ResolvedTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import {
  assertSessionTranscriptHot,
  readHotSessionTranscriptSnapshot,
} from "./session-cold-storage-state.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { projectAssistantTranscriptText } from "./transcript-assistant-delivery-read.js";
import {
  readTranscriptPayload,
  transcriptEventJsonSql,
  transcriptEventNavigationSql,
} from "./transcript-payload.js";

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

export function readTranscriptEventAtSeqInTransaction(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  seq: number,
): SessionTranscriptEventRow | undefined {
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("transcript_events")
      .select(["event_json", "event_zstd", "event_utf8_bytes", "seq"])
      .where("session_id", "=", sessionId)
      .where("seq", "=", seq),
  );
  return row
    ? {
        event: JSON.parse(readTranscriptPayload(row)),
        seq: sqliteNumber(row.seq),
      }
    : undefined;
}

export function readTranscriptAppendIdentities(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  eventIds: readonly string[],
  keys: readonly string[],
) {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor?.transcript.complete) {
    const selected = new Map(
      eventIds.flatMap((eventId) => {
        const row = actor.transcript.identities.get(eventId);
        return row ? [[eventId, row] as const] : [];
      }),
    );
    const remainingKeys = new Set(keys);
    if (remainingKeys.size > 0) {
      for (const row of actor.transcript.identities.values()) {
        if (
          row.message_idempotency_key !== null &&
          remainingKeys.delete(row.message_idempotency_key)
        ) {
          selected.set(row.event_id, row);
          if (remainingKeys.size === 0) {
            break;
          }
        }
      }
    }
    return [...selected.values()];
  }
  return executeSqliteQuerySync(
    database.db,
    getSessionKysely(database.db)
      .selectFrom("transcript_event_identities")
      .select(["event_id", "seq", "message_idempotency_key"])
      .where("session_id", "=", sessionId)
      .where((eb) => {
        const keyMatch =
          keys.length === 0
            ? eb.lit(false)
            : eb("message_idempotency_key", "in", keys.length <= 64 ? keys : sqliteStringSet(keys));
        return eventIds.length > 0
          ? eb.or([eb("event_id", "in", sqliteStringSet(eventIds)), keyMatch])
          : keyMatch;
      }),
  ).rows;
}

export function hasSessionTranscriptMessageInDatabase(
  database: Pick<OpenClawAgentDatabase, "db" | "path">,
  sessionId: string,
): boolean {
  const db = getNodeSqliteKysely<DB>(database.db);
  return readHotSessionTranscriptSnapshot(database, sessionId, "presence", () => {
    const message = executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("transcript_event_identities")
        .select("seq")
        .where("session_id", "=", sessionId)
        .where("event_type", "=", "message")
        .limit(1),
    );
    if (message) {
      return true;
    }
    const classified = db
      .selectFrom("transcript_event_identities")
      .select("seq")
      .where("session_id", "=", sessionId)
      .where("event_type", "is not", null);
    const rows = iterateSqliteQuerySync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select(transcriptEventNavigationSql(database.db).as("event_json"))
        .where("session_id", "=", sessionId)
        .where("seq", "not in", classified)
        .orderBy("seq", "desc"),
    );
    return (
      findTranscriptEventInRows(
        rows,
        (event) =>
          typeof event === "object" &&
          event !== null &&
          "type" in event &&
          event.type === "message",
      ) !== undefined
    );
  });
}

export function findTranscriptEventInRows(
  rows: Iterable<{ event_json: string }>,
  match: (event: TranscriptEvent) => boolean,
  malformed: "skip" | "throw" = "skip",
): { event: TranscriptEvent } | undefined {
  for (const row of rows) {
    try {
      const event = JSON.parse(row.event_json) as TranscriptEvent;
      if (match(event)) {
        return { event };
      }
    } catch (error) {
      if (malformed === "throw") {
        throw error;
      }
    }
  }
  return undefined;
}

export function readTranscriptHeaderFromDatabase(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  sessionId: string,
): unknown {
  return readHotSessionTranscriptSnapshot(database, sessionId, "header", () => {
    const db = getNodeSqliteKysely<DB>(database.db);
    const row = executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("transcript_events")
        .select(transcriptEventJsonSql(database.db).as("event_json"))
        .where("session_id", "=", sessionId)
        .orderBy("seq", "asc")
        .limit(1),
    );
    return row ? JSON.parse(row.event_json) : undefined;
  });
}

export function readLatestAssistantTextFromDatabase(
  database: Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">,
  scope: Pick<ResolvedTranscriptReadScope, "agentId" | "sessionId" | "sessionKey">,
): LatestTranscriptAssistantText | undefined {
  return runSqliteReadSnapshotSync(
    database.db,
    () => {
      assertSessionTranscriptHot(database.db, scope.sessionId);
      const db = getNodeSqliteKysely<DB>(database.db);
      const beforeEventSeq = resolveSqliteSessionTranscriptReadFence({
        database,
        ...scope,
      })?.beforeRawSeq;
      const rows = iterateSqliteQuerySync(
        database.db,
        db
          .selectFrom("transcript_events as te")
          .innerJoin("transcript_event_identities as ti", (join) =>
            join.onRef("ti.session_id", "=", "te.session_id").onRef("ti.seq", "=", "te.seq"),
          )
          .select(transcriptEventJsonSql(database.db, "te").as("event_json"))
          .where("te.session_id", "=", scope.sessionId)
          .where("ti.event_type", "=", "message")
          .$if(beforeEventSeq !== undefined, (query) => query.where("ti.seq", "<", beforeEventSeq!))
          .orderBy("ti.seq", "desc"),
      );
      for (const row of rows) {
        const latest = parseLatestAssistantMessageEvent(row.event_json);
        if (!latest) {
          continue;
        }
        const text = projectAssistantTranscriptText(latest.message, latest.id);
        if (text) {
          return text;
        }
      }
      return undefined;
    },
    {
      databaseLabel: database.path,
      operationLabel: "latest assistant fenced read",
    },
  );
}

function parseLatestAssistantMessageEvent(
  raw: string,
): LatestTranscriptAssistantMessage | undefined {
  try {
    return readLatestAssistantMessageEvent(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function readLatestAssistantMessageEvent(
  event: unknown,
): LatestTranscriptAssistantMessage | undefined {
  const parsed = asOptionalRecord(event);
  const message = asOptionalRecord(parsed?.message);
  if (!message || message.role !== "assistant") {
    return undefined;
  }
  if (isTranscriptOnlyOpenClawAssistantModel(message.provider, message.model)) {
    return undefined;
  }
  return {
    ...(typeof parsed?.id === "string" && parsed.id.trim() ? { id: parsed.id } : {}),
    message,
  };
}
