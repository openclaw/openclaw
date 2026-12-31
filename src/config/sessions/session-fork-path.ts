import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { OpenClawAgentReadOnlyDatabase } from "../../state/openclaw-agent-db-readonly-open.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { isCanonicalSessionTranscriptEntry } from "./transcript-tree.js";
import type { TranscriptRun } from "./transcript-v2-ranges.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

export type SharedForkPath = {
  runs: TranscriptRun[];
  lastSeq: number;
  leafEventId: string;
};

function getForkPathKysely(database: OpenClawAgentReadOnlyDatabase) {
  return getTranscriptKysely<
    Pick<DB, "session_transcript_active_events" | "transcript_event_identities">
  >(database.db);
}

export function readActiveForkPosition(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  eventId: string,
): { position: number; seq: number } | undefined {
  return executeSqliteQueryTakeFirstSync(
    database.db,
    getForkPathKysely(database)
      .selectFrom("transcript_event_identities as identity")
      .innerJoin("session_transcript_active_events as active", (join) =>
        join
          .onRef("active.session_id", "=", "identity.session_id")
          .onRef("active.event_seq", "=", "identity.seq"),
      )
      .select(["active.active_position as position", "active.event_seq as seq"])
      .where("identity.session_id", "=", sessionId)
      .where("identity.event_id", "=", eventId),
  );
}

/**
 * Finds the stretches that hold a chat's history before a position. A path read earlier from the
 * same generation stays valid while its last entry keeps its position, because that entry fixes
 * every one before it. Only later entries are read then.
 */
export function readSharedForkPath(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
  endPosition: number,
  earlier?: SharedForkPath,
): SharedForkPath | undefined {
  const db = getForkPathKysely(database);
  const earlierEnd = earlier?.runs.reduce((sum, run) => sum + run.end - run.first, 0) ?? 0;
  const known =
    earlier &&
    earlierEnd <= endPosition &&
    executeSqliteQueryTakeFirstSync(
      database.db,
      db
        .selectFrom("session_transcript_active_events")
        .select("event_seq")
        .where("session_id", "=", sessionId)
        .where("active_position", "=", earlierEnd - 1),
    )?.event_seq === earlier.lastSeq
      ? earlier
      : undefined;
  if (known && earlierEnd === endPosition) {
    return known;
  }
  const steps = db
    .selectFrom("session_transcript_active_events as active")
    .innerJoin("transcript_event_identities as identity", (join) =>
      join
        .onRef("identity.session_id", "=", "active.session_id")
        .onRef("identity.seq", "=", "active.event_seq"),
    )
    .select((eb) => [
      "active.active_position",
      "active.event_seq",
      "identity.parent_id",
      eb.fn
        .agg<string | null>("lag", ["identity.event_id"])
        .over((window) => window.orderBy("active.active_position"))
        .as("previous_id"),
    ])
    .where("active.session_id", "=", sessionId)
    .where("active.active_position", "<", endPosition)
    .$if(known !== undefined, (query) =>
      query.where("active.active_position", ">=", earlierEnd - 1),
    );
  const stretches = executeSqliteQuerySync(
    database.db,
    db
      .selectFrom(steps.as("step"))
      .$if(known !== undefined, (query) => query.where("step.active_position", ">=", earlierEnd))
      .select((eb) => [
        eb.fn.min("step.event_seq").as("first"),
        eb.fn.max("step.event_seq").as("last"),
        eb.fn.countAll<number>().as("events"),
        eb.fn
          .count(
            eb
              .case()
              .when("step.parent_id", "is distinct from", eb.ref("step.previous_id"))
              .then(1)
              .end(),
          )
          .as("broken"),
      ])
      .groupBy((eb) => eb("step.event_seq", "-", eb.ref("step.active_position")))
      .orderBy((eb) => eb.fn.min("step.active_position")),
  ).rows;
  const runs: TranscriptRun[] = known ? known.runs.map((run) => ({ ...run })) : [];
  let events = known ? earlierEnd : 0;
  let lastSeq = known?.lastSeq ?? 0;
  for (const stretch of stretches) {
    if (
      Number(stretch.broken) > 0 ||
      stretch.first <= lastSeq ||
      stretch.last - stretch.first + 1 !== stretch.events
    ) {
      return undefined;
    }
    const previous = runs.at(-1);
    if (previous?.end === stretch.first) {
      previous.end = stretch.last + 1;
    } else {
      runs.push({ first: stretch.first, end: stretch.last + 1 });
    }
    events += stretch.events;
    lastSeq = stretch.last;
  }
  const leaf =
    events === endPosition && lastSeq > 0
      ? readTranscriptEventAtSeqInTransaction(database, sessionId, lastSeq)?.event
      : undefined;
  return isCanonicalSessionTranscriptEntry(leaf) && typeof leaf.id === "string"
    ? { runs, lastSeq, leafEventId: leaf.id }
    : undefined;
}
