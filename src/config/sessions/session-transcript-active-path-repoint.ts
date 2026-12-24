import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import {
  replaceSessionTranscriptIndexSuffixInTransaction,
  selectSessionTranscriptProjectionState,
  SYNC_REBUILD_MAX_BYTES,
  type SessionTranscriptIndexProjection,
} from "./session-transcript-index.js";
import {
  extractTranscriptIndexEntry,
  hasTranscriptMessage,
  shouldProjectActiveEvent,
  transcriptEventContextEligibility,
} from "./session-transcript-projection-append.js";
import {
  projectionFactsColumns,
  projectionRowFacts,
} from "./session-transcript-projection-rebuild.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

type RepointDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  | "session_transcript_active_events"
  | "session_transcript_index_state"
  | "transcript_event_identities"
  | "transcript_events"
>;

const MAX_REPOINT_BRANCH_EVENTS = 4_000;

export type SessionTranscriptActivePathRepoint = {
  retainedActiveCount: number;
  retainedActiveMessageCount: number;
  removedMessageIds: string[];
  branchSeqs: number[];
  leafEventId: string | null;
};

function kysely(db: EngineConnection) {
  return getTranscriptKysely<RepointDatabase>(db);
}

export function prepareSessionTranscriptActivePathRepoint(
  db: EngineConnection,
  sessionId: string,
  leafEventId: string | null,
  readCanonicalPath: (leafEventId: string) => readonly number[] | undefined,
): SessionTranscriptActivePathRepoint | undefined {
  const state = executeSqliteQueryTakeFirstSync(
    db,
    selectSessionTranscriptProjectionState(db, sessionId),
  );
  if (!state || state.needs_rebuild !== 0 || state.has_unclassified) {
    return undefined;
  }
  const db2 = kysely(db);
  const readActivePosition = (eventSeq: number) =>
    executeSqliteQueryTakeFirstSync(
      db,
      db2
        .selectFrom("session_transcript_active_events")
        .select("active_position")
        .where("session_id", "=", sessionId)
        .where("event_seq", "=", eventSeq),
    )?.active_position ?? null;
  const readLeafSeq = (eventId: string) =>
    executeSqliteQueryTakeFirstSync(
      db,
      db2
        .selectFrom("transcript_event_identities")
        .select("seq")
        .where("session_id", "=", sessionId)
        .where("event_id", "=", eventId),
    )?.seq;
  const branchSeqs: number[] = [];
  let commonPosition = -1;
  if (leafEventId !== null) {
    const leafSeq = readLeafSeq(leafEventId);
    if (leafSeq === undefined) {
      return undefined;
    }
    const leafPosition = readActivePosition(leafSeq);
    if (leafPosition !== null) {
      commonPosition = leafPosition;
    } else {
      const path = readCanonicalPath(leafEventId);
      if (!path || path.length === 0) {
        return undefined;
      }
      for (let index = path.length - 1; index >= 0; index -= 1) {
        const position = readActivePosition(path[index]!);
        if (position !== null) {
          commonPosition = position;
          break;
        }
        if (branchSeqs.length >= MAX_REPOINT_BRANCH_EVENTS) {
          return undefined;
        }
        branchSeqs.push(path[index]!);
      }
      branchSeqs.reverse();
    }
  }
  if (branchSeqs.length > 0) {
    const bytes = executeSqliteQueryTakeFirstSync(
      db,
      db2
        .selectFrom("transcript_events")
        .select((eb) => eb.fn.sum<number>(transcriptEventReadBytesSql()).as("branch_bytes"))
        .where("session_id", "=", sessionId)
        .where("seq", "in", branchSeqs),
    )?.branch_bytes;
    if ((bytes ?? 0) > SYNC_REBUILD_MAX_BYTES) {
      return undefined;
    }
  }
  const retainedActiveCount = commonPosition + 1;
  const retained = executeSqliteQueryTakeFirstSync(
    db,
    db2
      .selectFrom("session_transcript_active_events")
      .select((eb) => eb.fn.countAll<number>().as("messages"))
      .where("session_id", "=", sessionId)
      .where("active_position", "<", retainedActiveCount)
      .where("message_position", "is not", null),
  );
  const removedMessageIds = executeSqliteQuerySync(
    db,
    db2
      .selectFrom("session_transcript_active_events as active")
      .innerJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "active.session_id")
          .onRef("identity.seq", "=", "active.event_seq"),
      )
      .select("identity.event_id")
      .where("active.session_id", "=", sessionId)
      .where("active.active_position", ">=", retainedActiveCount)
      .where("active.message_position", "is not", null),
  ).rows.map((row) => row.event_id);
  return {
    retainedActiveCount,
    retainedActiveMessageCount: retained?.messages ?? 0,
    removedMessageIds,
    branchSeqs,
    leafEventId,
  };
}

export function applySessionTranscriptActivePathRepoint(
  db: EngineConnection,
  sessionId: string,
  plan: SessionTranscriptActivePathRepoint,
  indexedSeq: number,
): void {
  const activeRows: SessionTranscriptIndexProjection["activeRows"] = [];
  let activePosition = plan.retainedActiveCount;
  let messagePosition = plan.retainedActiveMessageCount;
  if (plan.branchSeqs.length > 0) {
    const rows = iterateSqliteQuerySync(
      db,
      kysely(db)
        .selectFrom("transcript_events")
        .select([transcriptEventJsonSql(db).as("event_json"), "seq", "created_at"])
        .select(projectionFactsColumns(db))
        .where("session_id", "=", sessionId)
        .where("seq", "in", plan.branchSeqs)
        .orderBy("seq", "asc"),
    );
    for (const row of rows) {
      const event: unknown = JSON.parse(row.event_json);
      const ftsEntry = extractTranscriptIndexEntry(event, row.created_at);
      if (!shouldProjectActiveEvent(event)) {
        continue;
      }
      const contextEligible = transcriptEventContextEligibility(event);
      activeRows.push({
        activePosition: activePosition++,
        contextEligible,
        eventSeq: row.seq,
        facts: projectionRowFacts(row, contextEligible),
        messagePosition: hasTranscriptMessage(event) ? messagePosition++ : null,
        ...(ftsEntry ? { ftsEntry } : {}),
      });
    }
  }
  replaceSessionTranscriptIndexSuffixInTransaction(db, sessionId, {
    unchangedBeforeSeq: 0,
    retainedActiveCount: plan.retainedActiveCount,
    removedMessageIds: plan.removedMessageIds,
    next: {
      activeRows,
      activeMessageCount: messagePosition,
      indexedSeq,
      leafEventId: plan.leafEventId,
    },
  });
}
