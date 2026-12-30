import type { InferResult } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import {
  isUnreadableTranscriptError,
  replaceSessionTranscriptIndexSuffixInTransaction,
  SYNC_REBUILD_MAX_BYTES,
  type SessionTranscriptIndexProjection,
  type SessionTranscriptProjectionState,
} from "./session-transcript-index.js";
import { readTranscriptNavigation } from "./session-transcript-navigation.js";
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
import { transcriptEventJsonSql, transcriptEventNavigationSql } from "./transcript-payload.js";
import {
  isSessionTranscriptSideAppendEntry,
  parseSessionTranscriptTreeEntry,
} from "./transcript-tree.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

type RepointDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  "session_transcript_active_events" | "transcript_event_identities" | "transcript_events"
>;

const MAX_REPOINT_BRANCH_EVENTS = 4_000;

type SessionTranscriptActivePathRepoint = {
  retainedActiveCount: number;
  retainedActiveMessageCount: number;
  removedMessageIds: string[];
  branchSeqs: number[];
  leafEventId: string | null;
};

export type SessionTranscriptBranchPathReader = (
  leafEventId: string,
) => readonly number[] | undefined;

function kysely(db: EngineConnection) {
  return getTranscriptKysely<RepointDatabase>(db);
}

function readSideBranchPath(
  db: EngineConnection,
  sessionId: string,
  leafEventId: string,
): number[] | undefined {
  const query = kysely(db)
    .selectFrom("transcript_event_identities as identity")
    .innerJoin("transcript_events as event", (join) =>
      join
        .onRef("event.session_id", "=", "identity.session_id")
        .onRef("event.seq", "=", "identity.seq"),
    )
    .leftJoin("session_transcript_active_events as active", (join) =>
      join
        .onRef("active.session_id", "=", "identity.session_id")
        .onRef("active.event_seq", "=", "identity.seq"),
    )
    .select(["identity.seq", "identity.parent_id", "active.active_position"])
    .select(transcriptEventNavigationSql(db, "event").as("navigation_json"))
    .where("identity.session_id", "=", sessionId);
  const read = prepareSqliteQuerySync<string, InferResult<typeof query>[number]>(db, (parameter) =>
    query.where(
      "identity.event_id",
      "=",
      parameter((eventId) => eventId),
    ),
  );
  const path: number[] = [];
  let eventId: string | null = leafEventId;
  let childSeq = Number.POSITIVE_INFINITY;
  while (eventId !== null && path.length <= MAX_REPOINT_BRANCH_EVENTS) {
    const row: InferResult<typeof query>[number] | undefined = read(eventId).rows[0];
    if (!row || row.seq >= childSeq) {
      return undefined;
    }
    path.push(row.seq);
    if (row.active_position !== null) {
      return path.toReversed();
    }
    if (!isSessionTranscriptSideAppendEntry(readTranscriptNavigation(row.navigation_json))) {
      return undefined;
    }
    childSeq = row.seq;
    eventId = row.parent_id;
  }
  return undefined;
}

function hasResetAfter(db: EngineConnection, sessionId: string, seq: number): boolean {
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      kysely(db)
        .selectFrom("transcript_event_identities")
        .select("seq")
        .where("session_id", "=", sessionId)
        .where("event_type", "=", "reset")
        .where("seq", ">", seq)
        .limit(1),
    ) !== undefined
  );
}

function prepareSessionTranscriptActivePathRepoint(
  db: EngineConnection,
  sessionId: string,
  leafEventId: string | null,
  activeMessageCount: number,
  readBranchPath: SessionTranscriptBranchPathReader,
): SessionTranscriptActivePathRepoint | undefined {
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
  let commonSeq = -1;
  if (leafEventId !== null) {
    const leafSeq = readLeafSeq(leafEventId);
    if (leafSeq === undefined) {
      return undefined;
    }
    const leafPosition = readActivePosition(leafSeq);
    if (leafPosition !== null) {
      commonPosition = leafPosition;
      commonSeq = leafSeq;
    } else {
      const path = readBranchPath(leafEventId);
      if (!path || path.length === 0) {
        return undefined;
      }
      for (let index = path.length - 1; index >= 0; index -= 1) {
        const position = readActivePosition(path[index]!);
        if (position !== null) {
          commonPosition = position;
          commonSeq = path[index]!;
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
  if (hasResetAfter(db, sessionId, commonSeq)) {
    return undefined;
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
  const removedMessages = executeSqliteQuerySync(
    db,
    db2
      .selectFrom("session_transcript_active_events as active")
      .leftJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "active.session_id")
          .onRef("identity.seq", "=", "active.event_seq"),
      )
      .select(["identity.event_id", "active.message_position"])
      .where("active.session_id", "=", sessionId)
      .where("active.active_position", ">=", retainedActiveCount)
      .where("active.message_position", "is not", null)
      .orderBy("active.active_position", "asc"),
  ).rows;
  return {
    retainedActiveCount,
    retainedActiveMessageCount: removedMessages[0]?.message_position ?? activeMessageCount,
    removedMessageIds: removedMessages.flatMap((row) => row.event_id ?? []),
    branchSeqs,
    leafEventId,
  };
}

function readSessionTranscriptBranchRows(
  db: EngineConnection,
  sessionId: string,
  plan: SessionTranscriptActivePathRepoint,
): Pick<SessionTranscriptIndexProjection, "activeRows" | "activeMessageCount"> {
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
  return { activeRows, activeMessageCount: messagePosition };
}

function applySessionTranscriptActivePathRepoint(
  db: EngineConnection,
  sessionId: string,
  plan: SessionTranscriptActivePathRepoint,
  { activeRows, activeMessageCount }: ReturnType<typeof readSessionTranscriptBranchRows>,
  indexedSeq: number,
): SessionTranscriptProjectionState {
  const state = replaceSessionTranscriptIndexSuffixInTransaction(db, sessionId, {
    unchangedBeforeSeq: 0,
    retainedActiveCount: plan.retainedActiveCount,
    removedMessageIds: plan.removedMessageIds,
    next: {
      activeRows,
      activeMessageCount,
      indexedSeq,
      leafEventId: plan.leafEventId,
    },
  });
  const actor = readSessionActorTransactionState({ db }, { sessionId });
  if (actor) {
    const active = new Map(actor.transcript.active);
    for (const [seq, row] of active) {
      if (row.active_position >= plan.retainedActiveCount) {
        active.delete(seq);
      }
    }
    for (const row of activeRows) {
      active.set(row.eventSeq, {
        session_id: sessionId,
        active_position: row.activePosition,
        context_eligible: row.contextEligible,
        event_seq: row.eventSeq,
        message_position: row.messagePosition,
      });
    }
    actor.transcript.active = active;
    actor.transcript.contextStats = undefined;
  }
  return state;
}

export function repointSessionTranscriptActivePathInTransaction(
  db: EngineConnection,
  sessionId: string,
  leafControl: unknown,
  indexedSeq: number,
  state: Readonly<SessionTranscriptProjectionState>,
  readBranchPath: SessionTranscriptBranchPathReader = (leafEventId) =>
    readSideBranchPath(db, sessionId, leafEventId),
): SessionTranscriptProjectionState | undefined {
  const target = parseSessionTranscriptTreeEntry(leafControl);
  if (
    target?.leafId === undefined ||
    target.appendParentId !== target.leafId ||
    target.appendMode ||
    indexedSeq !== state.indexedSeq + 1 ||
    (state.leafEventId === null && state.activeEventCount > 0)
  ) {
    return undefined;
  }
  let plan: SessionTranscriptActivePathRepoint | undefined;
  let rows: ReturnType<typeof readSessionTranscriptBranchRows>;
  try {
    plan = prepareSessionTranscriptActivePathRepoint(
      db,
      sessionId,
      target.leafId,
      state.activeMessageCount,
      readBranchPath,
    );
    if (!plan) {
      return undefined;
    }
    rows = readSessionTranscriptBranchRows(db, sessionId, plan);
  } catch (error) {
    if (isUnreadableTranscriptError(error)) {
      return undefined;
    }
    throw error;
  }
  return applySessionTranscriptActivePathRepoint(db, sessionId, plan, rows, indexedSeq);
}
