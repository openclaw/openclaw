import type { Compilable, Kysely } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { TranscriptV2Database } from "../../state/openclaw-agent-transcript-v2-schema.js";
import { mayShareTranscript } from "./transcript-v2-read.js";

type RangeDatabase = Omit<DB, "session_transcript_fts"> &
  TranscriptV2Database & {
    session_transcript_fts: DB["session_transcript_fts"] & { rowid: number };
  };
type TranscriptRange = TranscriptV2Database["transcript_v2_ranges"];

export const TRANSCRIPT_EVENT_COLUMNS = [
  "seq",
  "event_json",
  "event_zstd",
  "event_utf8_bytes",
  "navigation_json",
  "navigation_type",
  "navigation_custom_type",
  "navigation_display",
  "message_role",
  "navigation_last_type",
  "navigation_last_custom_type",
  "navigation_valid",
  "created_at",
] as const;
export const TRANSCRIPT_IDENTITY_COLUMNS = [
  "event_id",
  "seq",
  "event_type",
  "parent_id",
  "message_idempotency_key",
  "created_at",
] as const;
export const TRANSCRIPT_ACTIVE_COLUMNS = [
  "active_position",
  "event_seq",
  "message_position",
  "context_eligible",
] as const;
export const TRANSCRIPT_FACT_COLUMNS = [
  "seq",
  "serialized_bytes",
  "dependency_navigation_json",
] as const;

function readRanges(database: EngineConnection, sessionId: string): TranscriptRange[] {
  return executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<RangeDatabase>(database)
      .selectFrom("transcript_v2_ranges")
      .selectAll()
      .where("session_id", "=", sessionId)
      .orderBy("first_seq"),
  ).rows;
}

/** Consecutive history stored by one chat, as inclusive sequences or active positions. */
type TranscriptStretch = { ownerId: string; first: number; last: number };

function readStretches(
  database: EngineConnection,
  sessionId: string,
  by: "sequence" | "position",
): TranscriptStretch[] {
  const stretches: TranscriptStretch[] = [];
  let next = 0;
  const own = (last: number) => {
    if (next <= last) {
      stretches.push({ ownerId: sessionId, first: next, last });
    }
  };
  const ranges = mayShareTranscript(database, sessionId) ? readRanges(database, sessionId) : [];
  for (const range of ranges) {
    const first = by === "sequence" ? range.first_seq : range.first_active;
    const last = by === "sequence" ? range.end_seq - 1 : range.last_active;
    if (first === null || last === null) {
      continue;
    }
    own(first - 1);
    stretches.push({ ownerId: range.owner_id, first, last });
    next = last + 1;
  }
  own(Number.MAX_SAFE_INTEGER);
  return stretches;
}

/**
 * Reads a chat's stored rows in order, one stretch at a time, so a caller that needs only the first
 * or last few never sorts a whole fork. Each query must stay within its stretch's owner and bounds.
 */
export function* readTranscriptInOrder<Database, Row>(
  database: EngineConnection,
  sessionId: string,
  order: { by: "sequence" | "position"; descending?: boolean; limit?: number },
  select: (
    db: Kysely<Database>,
    stretch: TranscriptStretch,
  ) => Compilable<Row> & { limit(count: number): Compilable<Row> },
): Generator<Row> {
  const db = getNodeSqliteKysely<Database>(database);
  const stretches = readStretches(database, sessionId, order.by);
  let remaining = order.limit ?? Number.POSITIVE_INFINITY;
  for (const stretch of order.descending ? stretches.toReversed() : stretches) {
    const query = select(db, stretch);
    for (const row of iterateSqliteQuerySync(
      database,
      Number.isFinite(remaining) ? query.limit(remaining) : query,
    )) {
      yield row;
      remaining -= 1;
    }
    if (remaining <= 0) {
      return;
    }
  }
}

function copyEventRows(
  database: EngineConnection,
  from: string,
  to: string,
  first: number,
  end: number,
): void {
  const db = getNodeSqliteKysely<RangeDatabase>(database);
  executeSqliteQuerySync(
    database,
    db
      .insertInto("transcript_events")
      .columns(["session_id", ...TRANSCRIPT_EVENT_COLUMNS])
      .expression(
        db
          .selectFrom("transcript_events")
          .select((eb) => [eb.val(to).as("session_id"), ...TRANSCRIPT_EVENT_COLUMNS])
          .where("session_id", "=", from)
          .where("seq", ">=", first)
          .where("seq", "<", end),
      ),
  );
  executeSqliteQuerySync(
    database,
    db
      .insertInto("transcript_event_identities")
      .columns(["session_id", ...TRANSCRIPT_IDENTITY_COLUMNS])
      .expression(
        db
          .selectFrom("transcript_event_identities")
          .select((eb) => [eb.val(to).as("session_id"), ...TRANSCRIPT_IDENTITY_COLUMNS])
          .where("session_id", "=", from)
          .where("seq", ">=", first)
          .where("seq", "<", end),
      ),
  );
}

function copyProjectionRows(
  database: EngineConnection,
  from: string,
  to: string,
  first: number,
  end: number,
): void {
  const db = getNodeSqliteKysely<RangeDatabase>(database);
  executeSqliteQuerySync(
    database,
    db
      .insertInto("session_transcript_active_events")
      .columns(["session_id", ...TRANSCRIPT_ACTIVE_COLUMNS])
      .expression(
        db
          .selectFrom("session_transcript_active_events")
          .select((eb) => [eb.val(to).as("session_id"), ...TRANSCRIPT_ACTIVE_COLUMNS])
          .where("session_id", "=", from)
          .where("event_seq", ">=", first)
          .where("event_seq", "<", end),
      ),
  );
  executeSqliteQuerySync(
    database,
    db
      .insertInto("session_transcript_active_event_facts")
      .columns(["session_id", ...TRANSCRIPT_FACT_COLUMNS])
      .expression(
        db
          .selectFrom("session_transcript_active_event_facts")
          .select((eb) => [eb.val(to).as("session_id"), ...TRANSCRIPT_FACT_COLUMNS])
          .where("session_id", "=", from)
          .where("seq", ">=", first)
          .where("seq", "<", end),
      ),
  );
}

function readActiveEdge(
  database: EngineConnection,
  ownerId: string,
  first: number,
  end: number,
  direction: "asc" | "desc",
): number | null {
  const edge = executeSqliteQueryTakeFirstSync(
    database,
    getNodeSqliteKysely<RangeDatabase>(database)
      .selectFrom("session_transcript_active_events")
      .select("active_position")
      .where("session_id", "=", ownerId)
      .where("event_seq", ">=", first)
      .where("event_seq", "<", end)
      .orderBy("event_seq", direction)
      .limit(1),
  );
  return edge?.active_position ?? null;
}

/** Shared history is stored in reading order, so its first and last events hold the bounds. */
function readActiveBounds(
  database: EngineConnection,
  ownerId: string,
  first: number,
  end: number,
): Pick<TranscriptRange, "first_active" | "last_active"> {
  return {
    first_active: readActiveEdge(database, ownerId, first, end, "asc"),
    last_active: readActiveEdge(database, ownerId, first, end, "desc"),
  };
}

function searchRows(database: EngineConnection, ownerId: string, first: number, end: number) {
  return getNodeSqliteKysely<RangeDatabase>(database)
    .selectFrom("session_transcript_fts_rows as mapped")
    .innerJoin("transcript_event_identities as identity", (join) =>
      join
        .onRef("identity.session_id", "=", "mapped.session_id")
        .onRef("identity.event_id", "=", "mapped.message_id"),
    )
    .where("mapped.session_id", "=", ownerId)
    .where("identity.seq", ">=", first)
    .where("identity.seq", "<", end);
}

export function selectInheritedSearchRows(
  database: EngineConnection,
  sessionId: string,
  firstSeq: number,
  endSeq: number,
) {
  return getNodeSqliteKysely<RangeDatabase>(database)
    .selectFrom("transcript_v2_ranges as range")
    .innerJoin("transcript_event_identities as identity", (join) =>
      join
        .onRef("identity.session_id", "=", "range.owner_id")
        .onRef("identity.seq", ">=", "range.first_seq")
        .onRef("identity.seq", "<", "range.end_seq"),
    )
    .innerJoin("session_transcript_fts_rows as mapped", (join) =>
      join
        .onRef("mapped.session_id", "=", "range.owner_id")
        .onRef("mapped.message_id", "=", "identity.event_id"),
    )
    .innerJoin("session_transcript_fts as content", "content.rowid", "mapped.id")
    .select(["content.text", "content.message_id", "content.role", "content.timestamp"])
    .where("range.session_id", "=", sessionId)
    .where("identity.seq", ">=", firstSeq)
    .where("identity.seq", "<", endSeq)
    .orderBy("identity.seq");
}

function copySearchRows(
  database: EngineConnection,
  from: string,
  to: string,
  first: number,
  end: number,
): void {
  const db = getNodeSqliteKysely<RangeDatabase>(database);
  const rows = executeSqliteQuerySync(
    database,
    searchRows(database, from, first, end)
      .select(["mapped.id", "mapped.message_id"])
      .orderBy("mapped.id"),
  ).rows;
  for (const row of rows) {
    const inserted = executeSqliteQuerySync(
      database,
      db
        .insertInto("session_transcript_fts_rows")
        .values({ session_id: to, message_id: row.message_id })
        .returning("id"),
    ).rows[0]!;
    executeSqliteQuerySync(
      database,
      db
        .insertInto("session_transcript_fts")
        .columns(["rowid", "session_id", "message_id", "text", "role", "timestamp"])
        .expression(
          db
            .selectFrom("session_transcript_fts as content")
            .select((eb) => [
              eb.val(inserted.id).as("rowid"),
              eb.val(to).as("session_id"),
              "content.message_id",
              "content.text",
              "content.role",
              "content.timestamp",
            ])
            .where("content.rowid", "=", row.id),
        ),
    );
  }
}

function moveSearchRows(
  database: EngineConnection,
  from: string,
  to: string,
  first: number,
  end: number,
): void {
  executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<RangeDatabase>(database)
      .updateTable("session_transcript_fts_rows")
      .set({ session_id: to })
      .where("id", "in", searchRows(database, from, first, end).select("mapped.id")),
  );
}

function replaceRanges(
  database: EngineConnection,
  sessionId: string,
  ranges: readonly TranscriptRange[],
): void {
  const merged: TranscriptRange[] = [];
  for (const range of ranges.toSorted((left, right) => left.first_seq - right.first_seq)) {
    const previous = merged.at(-1);
    if (previous?.owner_id !== range.owner_id || previous.end_seq !== range.first_seq) {
      merged.push({ ...range });
      continue;
    }
    previous.end_seq = range.end_seq;
    previous.first_active ??= range.first_active;
    previous.last_active = range.last_active ?? previous.last_active;
  }
  const db = getNodeSqliteKysely<RangeDatabase>(database);
  withSqliteDatabaseWriteScope(database, [sqliteSessionIdWriteScope(sessionId)], () => {
    executeSqliteQuerySync(
      database,
      db.deleteFrom("transcript_v2_ranges").where("session_id", "=", sessionId),
    );
    if (merged.length) {
      executeSqliteQuerySync(database, db.insertInto("transcript_v2_ranges").values(merged));
    }
  });
}

function clipRange(
  database: EngineConnection,
  range: TranscriptRange,
  first: number,
  end: number,
  owner = range.owner_id,
): TranscriptRange[] {
  const first_seq = Math.max(range.first_seq, first);
  const end_seq = Math.min(range.end_seq, end);
  if (first_seq >= end_seq) {
    return [];
  }
  const bounds =
    first_seq === range.first_seq && end_seq === range.end_seq
      ? { first_active: range.first_active, last_active: range.last_active }
      : readActiveBounds(database, owner, first_seq, end_seq);
  return [{ session_id: range.session_id, first_seq, end_seq, owner_id: owner, ...bounds }];
}

export type TranscriptRun = { first: number; end: number };

function readGaps(database: EngineConnection, sessionId: string) {
  return executeSqliteQuerySync(
    database,
    getNodeSqliteKysely<RangeDatabase>(database)
      .selectFrom("transcript_v2_gaps")
      .select(["first_seq", "end_seq"])
      .where("session_id", "=", sessionId)
      .orderBy("first_seq"),
  ).rows;
}

export function shareTranscriptRuns(
  database: EngineConnection,
  sourceId: string,
  childId: string,
  requested: readonly TranscriptRun[],
): void {
  let runs = [...requested];
  for (const gap of readGaps(database, sourceId)) {
    runs = runs
      .flatMap((run) => [
        { first: run.first, end: Math.min(run.end, gap.first_seq) },
        { first: Math.max(run.first, gap.end_seq), end: run.end },
      ])
      .filter((run) => run.first < run.end);
  }
  if (
    !runs.length ||
    sourceId === childId ||
    runs.some((run, index) => run.first >= run.end || run.first < (runs[index - 1]?.end ?? 1))
  ) {
    throw new Error("Invalid shared transcript cut");
  }
  const inherited = readRanges(database, sourceId);
  const ranges: TranscriptRange[] = [];
  const gaps: RangeDatabase["transcript_v2_gaps"][] = [];
  const own = (first: number, end: number) => {
    if (first < end) {
      ranges.push({
        session_id: childId,
        first_seq: first,
        end_seq: end,
        owner_id: sourceId,
        ...readActiveBounds(database, sourceId, first, end),
      });
    }
  };
  let position = 1;
  for (const run of runs) {
    if (position < run.first) {
      gaps.push({ session_id: childId, first_seq: position, end_seq: run.first });
    }
    position = run.end;
    let next = run.first;
    for (const range of inherited) {
      if (range.end_seq <= run.first || range.first_seq >= run.end) {
        continue;
      }
      own(next, range.first_seq);
      ranges.push(...clipRange(database, { ...range, session_id: childId }, run.first, run.end));
      next = range.end_seq;
    }
    own(next, run.end);
  }
  replaceRanges(database, childId, ranges);
  if (gaps.length) {
    withSqliteDatabaseWriteScope(database, [sqliteSessionIdWriteScope(childId)], () =>
      executeSqliteQuerySync(
        database,
        getNodeSqliteKysely<RangeDatabase>(database).insertInto("transcript_v2_gaps").values(gaps),
      ),
    );
  }
}

export function transcriptSeqAtIndex(
  database: EngineConnection,
  sessionId: string,
  index: number,
): number {
  if (!mayShareTranscript(database, sessionId)) {
    return index;
  }
  let seq = index;
  for (const gap of readGaps(database, sessionId)) {
    if (gap.first_seq > seq) {
      break;
    }
    seq += gap.end_seq - gap.first_seq;
  }
  return seq;
}

export function copyTranscriptGaps(
  source: EngineConnection,
  destination: EngineConnection,
  sessionId: string,
): void {
  const gaps = readGaps(source, sessionId);
  if (gaps.length) {
    withSqliteDatabaseWriteScope(destination, [sqliteSessionIdWriteScope(sessionId)], () =>
      executeSqliteQuerySync(
        destination,
        getNodeSqliteKysely<RangeDatabase>(destination)
          .insertInto("transcript_v2_gaps")
          .values(
            gaps.map(({ first_seq, end_seq }) => ({ session_id: sessionId, first_seq, end_seq })),
          ),
      ),
    );
  }
}

export function dropTranscriptGaps(
  database: EngineConnection,
  sessionId: string,
  firstSeq: number,
): void {
  if (!mayShareTranscript(database, sessionId)) {
    return;
  }
  const db = getNodeSqliteKysely<RangeDatabase>(database);
  withSqliteDatabaseWriteScope(database, [sqliteSessionIdWriteScope(sessionId)], () => {
    executeSqliteQuerySync(
      database,
      db
        .deleteFrom("transcript_v2_gaps")
        .where("session_id", "=", sessionId)
        .where("first_seq", ">=", firstSeq),
    );
    executeSqliteQuerySync(
      database,
      db
        .updateTable("transcript_v2_gaps")
        .set({ end_seq: firstSeq })
        .where("session_id", "=", sessionId)
        .where("end_seq", ">", firstSeq),
    );
  });
}

type RemovedTranscriptRows = "none" | "search" | "projection";

function handOffTranscriptRows(
  database: EngineConnection,
  ownerId: string,
  first: number,
  end: number,
  removed: RemovedTranscriptRows,
): void {
  const db = getNodeSqliteKysely<RangeDatabase>(database);
  for (;;) {
    const borrowed = executeSqliteQuerySync(
      database,
      db
        .selectFrom("transcript_v2_ranges")
        .selectAll()
        .where("owner_id", "=", ownerId)
        .where("end_seq", ">", first)
        .where("first_seq", "<", end)
        .orderBy("end_seq", "desc")
        .orderBy("first_seq")
        .orderBy("session_id"),
    ).rows;
    const heir = borrowed[0];
    if (!heir) {
      return;
    }
    const heirId = heir.session_id;
    const start = Math.max(heir.first_seq, first);
    const stop = Math.min(heir.end_seq, end);
    withSqliteDatabaseWriteScope(
      database,
      [ownerId, heirId].map((id) => sqliteSessionIdWriteScope(id)),
      () => {
        copyEventRows(database, ownerId, heirId, start, stop);
        copyProjectionRows(database, ownerId, heirId, start, stop);
        const transferSearch = removed === "none" ? copySearchRows : moveSearchRows;
        transferSearch(database, ownerId, heirId, start, stop);
      },
    );
    const affected = new Set(
      borrowed
        .filter((range) => range.end_seq > start && range.first_seq < stop)
        .map((range) => range.session_id),
    );
    for (const sessionId of affected) {
      const next: TranscriptRange[] = [];
      for (const range of readRanges(database, sessionId)) {
        if (range.owner_id !== ownerId || range.end_seq <= start || range.first_seq >= stop) {
          next.push(range);
          continue;
        }
        next.push(...clipRange(database, range, 1, start));
        if (sessionId !== heirId) {
          next.push(...clipRange(database, range, start, stop, heirId));
        }
        next.push(...clipRange(database, range, stop, range.end_seq));
      }
      replaceRanges(database, sessionId, next);
    }
  }
}

export function isolateTranscriptRows(
  database: EngineConnection,
  sessionId: string,
  window: { firstSeq: number; endSeq?: number; removed?: RemovedTranscriptRows },
): void {
  if (!mayShareTranscript(database, sessionId)) {
    return;
  }
  const first = Math.max(1, window.firstSeq);
  const end = window.endSeq ?? Number.MAX_SAFE_INTEGER;
  const removed = window.removed ?? "none";
  if (first >= end) {
    return;
  }
  handOffTranscriptRows(database, sessionId, first, end, removed);
  const ranges = readRanges(database, sessionId);
  const inherited = ranges.filter((range) => range.end_seq > first && range.first_seq < end);
  if (!inherited.length) {
    return;
  }
  withSqliteDatabaseWriteScope(database, [sqliteSessionIdWriteScope(sessionId)], () => {
    for (const { owner_id, first_seq, end_seq } of inherited) {
      const copied = [
        database,
        owner_id,
        sessionId,
        Math.max(first_seq, first),
        Math.min(end_seq, end),
      ] as const;
      copyEventRows(...copied);
      if (removed !== "projection") {
        copyProjectionRows(...copied);
      }
      if (removed === "none") {
        copySearchRows(...copied);
      }
    }
  });
  const kept: TranscriptRange[] = [];
  for (const range of ranges) {
    kept.push(...clipRange(database, range, 1, first));
    kept.push(...clipRange(database, range, end, range.end_seq));
  }
  replaceRanges(database, sessionId, kept);
}

export function isolateTranscriptEvents(
  database: EngineConnection,
  sessionId: string,
  seqs: Iterable<number>,
): void {
  if (!mayShareTranscript(database, sessionId)) {
    return;
  }
  let run: { firstSeq: number; endSeq: number } | undefined;
  for (const seq of [...new Set(seqs)].toSorted((left, right) => left - right)) {
    if (run?.endSeq === seq) {
      run.endSeq += 1;
      continue;
    }
    if (run) {
      isolateTranscriptRows(database, sessionId, run);
    }
    run = { firstSeq: seq, endSeq: seq + 1 };
  }
  if (run) {
    isolateTranscriptRows(database, sessionId, run);
  }
}

export function transcriptRowOwner(
  database: EngineConnection,
  sessionId: string,
  seq: number,
): string {
  if (!mayShareTranscript(database, sessionId)) {
    return sessionId;
  }
  const range = executeSqliteQueryTakeFirstSync(
    database,
    getNodeSqliteKysely<RangeDatabase>(database)
      .selectFrom("transcript_v2_ranges")
      .select("owner_id")
      .where("session_id", "=", sessionId)
      .where("first_seq", "<=", seq)
      .where("end_seq", ">", seq),
  );
  return range?.owner_id ?? sessionId;
}

export function releaseTranscriptRows(database: EngineConnection, sessionId: string): void {
  if (!mayShareTranscript(database, sessionId)) {
    return;
  }
  handOffTranscriptRows(database, sessionId, 1, Number.MAX_SAFE_INTEGER, "projection");
  replaceRanges(database, sessionId, []);
  dropTranscriptGaps(database, sessionId, 1);
}
