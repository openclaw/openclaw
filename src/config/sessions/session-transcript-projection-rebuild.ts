import {
  expressionBuilder,
  sql,
  type Expression,
  type Generated,
  type InferResult,
  type SqlBool,
} from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
  prepareSqliteQueryIterator,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import {
  createSessionTranscriptActiveFactsInserter,
  transcriptDependencyFactsProjectableSql,
} from "./session-transcript-active-facts.js";
import {
  createSessionTranscriptFtsInserter,
  deleteSessionTranscriptFtsRowsInTransaction,
} from "./session-transcript-fts.js";
import { readTranscriptNavigation } from "./session-transcript-navigation.js";
import {
  extractTranscriptIndexEntry,
  hasTranscriptMessage,
  prepareSessionTranscriptProjectionAppend,
  shouldProjectActiveEvent,
  transcriptEventContextEligibility,
  type PreparedSessionTranscriptProjectionAppend,
  type SessionTranscriptProjectionCursor,
  type TranscriptIndexEntry,
} from "./session-transcript-projection-append.js";
import {
  iterateTranscriptPayloadRows,
  transcriptEventReadBytesSql,
} from "./session-transcript-read-bytes.js";
import {
  transcriptEventDependencyNavigationSql,
  transcriptEventJsonSql,
  transcriptEventNavigationSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";
import {
  isCanonicalSessionTranscriptEntry,
  scanSessionTranscriptTree,
  selectSessionTranscriptTreePathNodes,
} from "./transcript-tree.js";

type TranscriptProjectionDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  | "session_windows"
  | "session_transcript_index_state"
  | "transcript_events"
  | "transcript_rewrite_watermarks"
> & {
  session_transcript_active_events: OpenClawAgentKyselyDatabase["session_transcript_active_events"] & {
    rowid: Generated<number>;
  };
};

export type PreparedSessionTranscriptProjectionMetadata = {
  activeEventCount: number;
  activeMessageCount: number;
  leafEventId: string | null;
  sessionId: string;
  sourceHasInvalidLeafControl: boolean;
  sourceIndexedSeq: number;
  sourceTranscriptGeneration: string | null;
  sourceTranscriptUpdatedAt: number | null;
};

export type PreparedSessionTranscriptProjection = PreparedSessionTranscriptProjectionMetadata & {
  activeRows: NonNullable<PreparedSessionTranscriptProjectionAppend["activeRow"]>[];
  ftsRows: Iterable<TranscriptIndexEntry>;
};

type ProjectionDeleteChunkResult = {
  hasMore: boolean;
};

type SessionTranscriptProjectionRow = {
  event_json: string;
  seq: number;
  created_at: number;
  serialized_bytes?: number;
  dependency_navigation_json?: string | null;
  navigation_type?: string | null;
};

type ProjectionRange = { first: number; last: number };

type SessionTranscriptProjectionSource = {
  sessionId: string;
  transcriptGeneration: string | null;
  transcriptUpdatedAt: number | null;
  rows: (navigationOnly?: boolean) => Iterable<SessionTranscriptProjectionRow>;
  row: (seq: number) => SessionTranscriptProjectionRow | undefined;
  range?: (range: ProjectionRange) => Iterable<SessionTranscriptProjectionRow>;
};

type TranscriptProjectionSourceSnapshot = {
  generation: string | null;
  latestSeq: number | undefined;
  transcriptUpdatedAt: number | null;
};

const PROJECTION_FINALIZE_TAIL_ROWS = 512;
const PROJECTION_FINALIZE_TAIL_BYTES = 256 * 1024;

function getProjectionKysely(db: EngineConnection) {
  return getNodeSqliteKysely<TranscriptProjectionDatabase>(db);
}

export function projectionFactsColumns(db: EngineConnection) {
  return [
    /* kysely-allow-raw: the projection retains the exact stored byte count and JSONL separator. */ sql<number>`${transcriptEventReadBytesSql()} + 1`.as(
      "serialized_bytes",
    ),
    /* kysely-allow-raw: malformed and deep legacy rows retain their prior read-time projection. */ sql<
      string | null
    >`CASE WHEN ${transcriptDependencyFactsProjectableSql(db, "transcript_events")}
      THEN ${transcriptEventDependencyNavigationSql(db, sql.lit(0), "transcript_events")} ELSE NULL END`.as(
      "dependency_navigation_json",
    ),
    transcriptPredicateSql(db, "navigation_type").as("navigation_type"),
  ];
}

export function projectionRowFacts(
  row: Pick<
    SessionTranscriptProjectionRow,
    "serialized_bytes" | "dependency_navigation_json" | "navigation_type"
  >,
  contextEligible: 0 | 1,
) {
  return row.serialized_bytes === undefined || row.dependency_navigation_json == null
    ? undefined
    : {
        serializedBytes: row.serialized_bytes,
        dependencyNavigationJson:
          row.navigation_type === "message" && contextEligible !== 0
            ? "{}"
            : row.dependency_navigation_json,
      };
}

function readCanonicalEventId(event: unknown): string | null {
  if (!isCanonicalSessionTranscriptEntry(event) || typeof event.id !== "string") {
    return null;
  }
  return event.id.trim() || null;
}

export function visitSessionTranscriptProjection(
  db: EngineConnection,
  sessionId: string,
  visitor: {
    activeRow: (row: PreparedSessionTranscriptProjection["activeRows"][number]) => void;
    ftsRow: (row: TranscriptIndexEntry, eventSeq: number) => void;
  },
): PreparedSessionTranscriptProjectionMetadata | undefined {
  const source = readProjectionSource(db, sessionId);
  return source ? visitProjectionSource(source, visitor) : undefined;
}

function readProjectionSession(db: EngineConnection, sessionId: string) {
  return executeSqliteQueryTakeFirstSync(
    db,
    getProjectionKysely(db)
      .selectFrom("session_windows as session")
      .leftJoin(
        "transcript_rewrite_watermarks as rewrite",
        "rewrite.session_id",
        "session.session_id",
      )
      .select(["session.transcript_updated_at", "rewrite.generation"])
      .where("session.session_id", "=", sessionId),
  );
}

function readProjectionSource(
  db: EngineConnection,
  sessionId: string,
): SessionTranscriptProjectionSource | undefined {
  const kysely = getProjectionKysely(db);
  const session = readProjectionSession(db, sessionId);
  if (!session) {
    return undefined;
  }
  const payload = [
    transcriptEventJsonSql(db).as("event_json"),
    "created_at",
    ...projectionFactsColumns(db),
  ] as const;
  const query = kysely
    .selectFrom("transcript_events")
    .select("seq")
    .select(payload)
    .where("session_id", "=", sessionId);
  const read = prepareSqliteQuerySync<number, InferResult<typeof query>[number]>(db, (parameter) =>
    query.where(
      "seq",
      "=",
      parameter((seq) => seq),
    ),
  );
  let readRange: SessionTranscriptProjectionSource["range"];
  return {
    sessionId,
    transcriptGeneration: session.generation,
    transcriptUpdatedAt: session.transcript_updated_at,
    rows: (navigationOnly) =>
      iterateTranscriptPayloadRows(db, sessionId, (page) =>
        navigationOnly
          ? page.select([transcriptEventNavigationSql(db).as("event_json"), "created_at"])
          : page.select(payload),
      ),
    row: (seq) => read(seq).rows[0],
    range: isPostgresSqlConnection(db)
      ? undefined
      : (range) => {
          readRange ??= prepareSqliteQueryIterator<
            ProjectionRange,
            InferResult<typeof query>[number]
          >(db, (parameter) =>
            query
              .where(
                "seq",
                ">=",
                parameter((bounds) => bounds.first),
              )
              .where(
                "seq",
                "<=",
                parameter((bounds) => bounds.last),
              )
              .orderBy("seq", "asc"),
          );
          return readRange(range);
        },
  };
}

export function selectSessionTranscriptProjectionReadSelection(
  navigationRows: Iterable<{ event_json: string; seq: number }>,
):
  | {
      sourceIndexedSeq: number;
      visibleSeqs: number[] | undefined;
      leafEventId: string | null;
      sourceHasInvalidLeafControl: boolean;
    }
  | undefined {
  let sourceIndexedSeq = -1;
  let sourceRowCount = 0;
  const tree = scanSessionTranscriptTree(
    (function* () {
      for (const row of navigationRows) {
        sourceIndexedSeq = row.seq;
        sourceRowCount += 1;
        const navigation = readTranscriptNavigation(row.event_json);
        yield { seq: row.seq, ...navigation };
      }
    })(),
  );
  if (sourceIndexedSeq < 0) {
    return undefined;
  }
  const visiblePath = selectSessionTranscriptTreePathNodes(tree, tree.leafId);
  return {
    sourceIndexedSeq,
    visibleSeqs:
      visiblePath.length === 0
        ? tree.hasLeafControl
          ? []
          : undefined
        : visiblePath.length === sourceRowCount
          ? undefined
          : visiblePath.map((node) => node.entry.seq),
    leafEventId: tree.appendParentId,
    sourceHasInvalidLeafControl: tree.hasInvalidLeafControl,
  };
}

function* readSelectedProjectionRows(
  source: SessionTranscriptProjectionSource,
  seqs: readonly number[],
) {
  let offset = 0;
  while (offset < seqs.length) {
    const first = seqs[offset++]!;
    let last = first;
    if (source.range) {
      while (seqs[offset] === last + 1) {
        offset++;
        last++;
      }
      if (last !== first) {
        yield* source.range({ first, last });
        continue;
      }
    }
    const row = source.row(first);
    if (row) {
      yield row;
    }
  }
}

function visitProjectionSource(
  source: SessionTranscriptProjectionSource,
  visitor: Parameters<typeof visitSessionTranscriptProjection>[2],
): PreparedSessionTranscriptProjectionMetadata | undefined {
  const selection = selectSessionTranscriptProjectionReadSelection(source.rows(true));
  if (!selection) {
    return undefined;
  }
  const rows =
    selection.visibleSeqs === undefined
      ? source.rows()
      : readSelectedProjectionRows(source, selection.visibleSeqs);
  let activeEventCount = 0;
  let activeMessageCount = 0;
  for (const row of rows) {
    const event: unknown = JSON.parse(row.event_json);
    const indexed = extractTranscriptIndexEntry(event, row.created_at);
    if (indexed) {
      visitor.ftsRow(indexed, row.seq);
    }
    if (!shouldProjectActiveEvent(event)) {
      continue;
    }
    const projectsMessage = hasTranscriptMessage(event);
    const contextEligible = transcriptEventContextEligibility(event);
    visitor.activeRow({
      activePosition: activeEventCount++,
      contextEligible,
      facts: projectionRowFacts(row, contextEligible),
      eventSeq: row.seq,
      messagePosition: projectsMessage ? activeMessageCount++ : null,
    });
  }
  return {
    activeEventCount,
    activeMessageCount,
    leafEventId: selection.leafEventId,
    sessionId: source.sessionId,
    sourceHasInvalidLeafControl: selection.sourceHasInvalidLeafControl,
    sourceIndexedSeq: selection.sourceIndexedSeq,
    sourceTranscriptGeneration: source.transcriptGeneration,
    sourceTranscriptUpdatedAt: source.transcriptUpdatedAt,
  };
}

export function prepareProjectionSource(
  source: SessionTranscriptProjectionSource,
): PreparedSessionTranscriptProjection | undefined {
  const activeRows: PreparedSessionTranscriptProjection["activeRows"] = [];
  const ftsEventSeqs: number[] = [];
  const metadata = visitProjectionSource(source, {
    activeRow: (row) => activeRows.push(row),
    ftsRow: (_row, seq) => ftsEventSeqs.push(seq),
  });
  if (!metadata) {
    return undefined;
  }
  return {
    ...metadata,
    activeRows,
    ftsRows: (function* () {
      for (const seq of ftsEventSeqs) {
        const row = source.row(seq);
        if (row) {
          const indexed = extractTranscriptIndexEntry(JSON.parse(row.event_json), row.created_at);
          if (indexed) {
            yield indexed;
          }
        }
      }
    })(),
  };
}

export function prepareSessionTranscriptProjection(
  db: EngineConnection,
  sessionId: string,
): PreparedSessionTranscriptProjection | undefined {
  return runSqliteReadSnapshotSync(
    db,
    () => {
      const source = readProjectionSource(db, sessionId);
      return source ? prepareProjectionSource(source) : undefined;
    },
    {
      databaseLabel: "agent transcript projection",
      operationLabel: "sessions.transcript-index.prepare",
    },
  );
}

function readProjectionSourceSnapshot(
  db: EngineConnection,
  sessionId: string,
): TranscriptProjectionSourceSnapshot {
  const kysely = getProjectionKysely(db);
  const session = readProjectionSession(db, sessionId);
  const latest = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom("transcript_events")
      .select("seq")
      .where("session_id", "=", sessionId)
      .orderBy("seq", "desc")
      .limit(1),
  );
  return {
    generation: session?.generation ?? null,
    latestSeq: latest?.seq,
    transcriptUpdatedAt: session?.transcript_updated_at ?? null,
  };
}

function sourceSnapshotMatches(
  snapshot: TranscriptProjectionSourceSnapshot,
  plan: PreparedSessionTranscriptProjectionMetadata,
): boolean {
  return (
    snapshot.generation === plan.sourceTranscriptGeneration &&
    snapshot.latestSeq === plan.sourceIndexedSeq &&
    snapshot.transcriptUpdatedAt === plan.sourceTranscriptUpdatedAt
  );
}

function projectionTailFitsCatchUpBounds(
  db: EngineConnection,
  plan: PreparedSessionTranscriptProjectionMetadata,
  snapshot: TranscriptProjectionSourceSnapshot,
): boolean {
  if (
    plan.sourceTranscriptGeneration === null ||
    snapshot.generation !== plan.sourceTranscriptGeneration ||
    snapshot.latestSeq === undefined ||
    snapshot.latestSeq < plan.sourceIndexedSeq
  ) {
    return false;
  }
  const tailRowCount = snapshot.latestSeq - plan.sourceIndexedSeq;
  if (tailRowCount > PROJECTION_FINALIZE_TAIL_ROWS) {
    return false;
  }
  const sizeRows = executeSqliteQuerySync(
    db,
    getProjectionKysely(db)
      .selectFrom("transcript_events")
      .select(["seq", transcriptEventReadBytesSql().as("event_bytes")])
      .where("session_id", "=", plan.sessionId)
      .where("seq", ">", plan.sourceIndexedSeq)
      .orderBy("seq", "asc")
      .limit(PROJECTION_FINALIZE_TAIL_ROWS + 1),
  ).rows;
  return (
    sizeRows.length === tailRowCount &&
    (sizeRows.at(-1)?.seq ?? plan.sourceIndexedSeq) === snapshot.latestSeq &&
    sizeRows.reduce((total, row) => total + row.event_bytes, 0) <= PROJECTION_FINALIZE_TAIL_BYTES
  );
}

export function claimPreparedSessionTranscriptProjectionInTransaction(
  db: EngineConnection,
  plan: PreparedSessionTranscriptProjectionMetadata,
  claimId: number,
): boolean {
  return withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(plan.sessionId)], () => {
    const kysely = getProjectionKysely(db);
    const claim = {
      active_event_count: 0,
      active_message_count: 0,
      indexed_seq: -1,
      leaf_event_id: null,
      needs_rebuild: 1,
      updated_at: claimId,
    };
    const result = executeSqliteQuerySync(
      db,
      kysely
        .insertInto("session_transcript_index_state")
        .columns([
          "session_id",
          "active_event_count",
          "active_message_count",
          "indexed_seq",
          "leaf_event_id",
          "needs_rebuild",
          "updated_at",
        ])
        .expression(
          kysely
            .selectFrom("session_windows")
            .select((eb) => [
              "session_id",
              eb.val(claim.active_event_count).as("active_event_count"),
              eb.val(claim.active_message_count).as("active_message_count"),
              eb.val(claim.indexed_seq).as("indexed_seq"),
              eb.val(claim.leaf_event_id).as("leaf_event_id"),
              eb.val(claim.needs_rebuild).as("needs_rebuild"),
              eb.val(claim.updated_at).as("updated_at"),
            ])
            .where("session_id", "=", plan.sessionId),
        )
        .onConflict((conflict) => conflict.column("session_id").doUpdateSet(claim)),
    );
    return Number(result.numAffectedRows ?? 0n) > 0;
  });
}

function projectionClaim(db: EngineConnection, sessionId: string, claimId: number) {
  return expressionBuilder().exists(
    getProjectionKysely(db)
      .selectFrom("session_transcript_index_state")
      .select("session_id")
      .where("session_id", "=", sessionId)
      .where("updated_at", "=", claimId)
      .where("needs_rebuild", "!=", 0),
  );
}

export function deletePreparedSessionTranscriptProjectionChunkInTransaction(
  db: EngineConnection,
  params: { claimId: number; maxRowsPerTable: number; sessionId: string },
): ProjectionDeleteChunkResult {
  return withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(params.sessionId)], () => {
    const claim = projectionClaim(db, params.sessionId, params.claimId);
    const kysely = getProjectionKysely(db);
    const identity = isPostgresSqlConnection(db) ? "event_seq" : "rowid";
    const active = Number(
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom("session_transcript_active_events")
          .where(claim)
          .$if(isPostgresSqlConnection(db), (query) =>
            query.where("session_id", "=", params.sessionId),
          )
          .where(
            identity,
            "in",
            kysely
              .selectFrom("session_transcript_active_events")
              .select(identity)
              .where("session_id", "=", params.sessionId)
              .limit(params.maxRowsPerTable),
          ),
      ).numAffectedRows ?? 0n,
    );
    const fts = deleteSessionTranscriptFtsRowsInTransaction(db, params.sessionId, {
      maxRows: params.maxRowsPerTable,
      condition: active === 0 ? claim : undefined,
    });
    return {
      hasMore: active === params.maxRowsPerTable || fts === params.maxRowsPerTable,
    };
  });
}

export function appendPreparedSessionTranscriptProjectionChunkInTransaction(
  db: EngineConnection,
  params: {
    claimId: number;
    activeRows?: PreparedSessionTranscriptProjection["activeRows"];
    ftsRows?: TranscriptIndexEntry[];
    sessionId: string;
  },
): void {
  return withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(params.sessionId)], () => {
    insertPreparedSessionTranscriptProjectionRows(
      db,
      params,
      projectionClaim(db, params.sessionId, params.claimId),
    );
  });
}

function insertPreparedSessionTranscriptProjectionRows(
  db: EngineConnection,
  params: {
    activeRows?: PreparedSessionTranscriptProjection["activeRows"];
    ftsRows?: TranscriptIndexEntry[];
    sessionId: string;
  },
  condition?: Expression<SqlBool>,
): void {
  const kysely = getProjectionKysely(db);
  const activeRows = params.activeRows;
  if (activeRows?.length) {
    const result = executeSqliteQuerySync(
      db,
      kysely
        .with(
          "input(active_position, context_eligible, event_seq, message_position)",
          () =>
            /* kysely-allow-raw: bounded numeric projection rows form the VALUES input to the conditional insert. */
            sql<
              Omit<OpenClawAgentKyselyDatabase["session_transcript_active_events"], "session_id">
            >`(values ${sql.join(activeRows.map((row) => sql`(${row.activePosition}, ${row.contextEligible}, ${row.eventSeq}, ${row.messagePosition})`))})`,
        )
        .insertInto("session_transcript_active_events")
        .columns([
          "session_id",
          "active_position",
          "context_eligible",
          "event_seq",
          "message_position",
        ])
        .expression((q) => {
          const input = q
            .selectFrom("input")
            .select((eb) => [
              eb.val(params.sessionId).as("session_id"),
              eb.cast<number>("active_position", "bigint").as("active_position"),
              eb.cast<number | null>("context_eligible", "bigint").as("context_eligible"),
              eb.cast<number>("event_seq", "bigint").as("event_seq"),
              eb.cast<number | null>("message_position", "bigint").as("message_position"),
            ]);
          return condition ? input.where(condition) : input;
        }),
    );
    if (!Number(result.numAffectedRows)) {
      return;
    }
    createSessionTranscriptActiveFactsInserter(db, params.sessionId)(activeRows);
  }
  if (params.ftsRows && params.ftsRows.length > 0) {
    const insertFts = createSessionTranscriptFtsInserter(
      db,
      params.sessionId,
      activeRows?.length ? undefined : condition,
    );
    insertFts(params.ftsRows);
  }
}

function prepareProjectionTailCatchUp(
  db: EngineConnection,
  plan: PreparedSessionTranscriptProjectionMetadata,
  snapshot: TranscriptProjectionSourceSnapshot,
) {
  const latestSeq = snapshot.latestSeq;
  if (
    plan.sourceHasInvalidLeafControl ||
    latestSeq === undefined ||
    !projectionTailFitsCatchUpBounds(db, plan, snapshot)
  ) {
    return undefined;
  }
  const rows = executeSqliteQuerySync(
    db,
    getProjectionKysely(db)
      .selectFrom("transcript_events")
      .select([transcriptEventJsonSql(db).as("event_json"), "seq", "created_at"])
      .select(projectionFactsColumns(db))
      .where("session_id", "=", plan.sessionId)
      .where("seq", ">", plan.sourceIndexedSeq)
      .where("seq", "<=", latestSeq)
      .orderBy("seq", "asc"),
  ).rows;
  const activeRows: PreparedSessionTranscriptProjection["activeRows"] = [];
  const ftsRows: TranscriptIndexEntry[] = [];
  let cursor: SessionTranscriptProjectionCursor = {
    activeEventCount: plan.activeEventCount,
    activeMessageCount: plan.activeMessageCount,
    indexedSeq: plan.sourceIndexedSeq,
    leafEventId: plan.leafEventId,
  };
  for (const row of rows) {
    const event: unknown = JSON.parse(row.event_json);
    if (isCanonicalSessionTranscriptEntry(event) && event.type === "reset") {
      return undefined;
    }
    const append = prepareSessionTranscriptProjectionAppend({
      createdAt: row.created_at,
      cursor,
      event,
      eventId: readCanonicalEventId(event),
      seq: row.seq,
    });
    if (!append) {
      return undefined;
    }
    cursor = append.cursor;
    if (append.activeRow) {
      append.activeRow.facts = projectionRowFacts(row, append.activeRow.contextEligible);
      activeRows.push(append.activeRow);
    }
    if (append.ftsRow) {
      ftsRows.push(append.ftsRow);
    }
  }
  return {
    ...plan,
    activeEventCount: cursor.activeEventCount,
    activeMessageCount: cursor.activeMessageCount,
    activeRows,
    ftsRows,
    leafEventId: cursor.leafEventId,
    sourceIndexedSeq: cursor.indexedSeq,
    sourceTranscriptUpdatedAt: snapshot.transcriptUpdatedAt,
  };
}

export function finalizePreparedSessionTranscriptProjectionInTransaction(
  db: EngineConnection,
  plan: PreparedSessionTranscriptProjectionMetadata,
  claimId: number,
): boolean {
  return withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(plan.sessionId)], () => {
    const snapshot = readProjectionSourceSnapshot(db, plan.sessionId);
    const exactSnapshot = sourceSnapshotMatches(snapshot, plan);
    const catchUpPlan = exactSnapshot
      ? undefined
      : prepareProjectionTailCatchUp(db, plan, snapshot);
    if (!exactSnapshot && !catchUpPlan) {
      return false;
    }
    const finalPlan = catchUpPlan ?? plan;
    const result = executeSqliteQuerySync(
      db,
      getProjectionKysely(db)
        .updateTable("session_transcript_index_state")
        .set({
          active_event_count: finalPlan.activeEventCount,
          active_message_count: finalPlan.activeMessageCount,
          indexed_seq: finalPlan.sourceIndexedSeq,
          leaf_event_id: finalPlan.leafEventId,
          needs_rebuild: 0,
          updated_at: Date.now(),
        })
        .where("session_id", "=", finalPlan.sessionId)
        .where("needs_rebuild", "!=", 0)
        .where("updated_at", "=", claimId),
    );
    if (!Number(result.numAffectedRows)) {
      return false;
    }
    if (catchUpPlan) {
      insertPreparedSessionTranscriptProjectionRows(db, catchUpPlan);
    }
    return true;
  });
}
