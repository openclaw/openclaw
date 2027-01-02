import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonExtractText } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  prepareSqliteQueryIterator,
  prepareSqliteQueryTakeFirstSync,
  sqliteNumberSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import type {
  PreparedTranscriptReport,
  TranscriptReportSelection,
} from "./session-accessor.sqlite-transcript-reports.types.js";
import {
  assertCurrentSessionTranscriptHeader,
  findSessionTranscriptHeader,
} from "./session-entry-codec.js";
import {
  isUnreadableTranscriptError,
  selectSessionTranscriptIndexStatus,
} from "./session-transcript-index.js";
import { iterateTranscriptPayloadRows } from "./session-transcript-read-bytes.js";
import {
  decodeSessionTranscriptReportFacts,
  projectSessionTranscriptReportFacts,
  type SessionTranscriptReportFacts,
} from "./session-transcript-report-facts.js";
import {
  findLatestCustomReport,
  readCustomReportRunId,
  TranscriptReportNavigation,
} from "./session-transcript-report-policy.js";
import {
  readTranscriptReportRunCoverage,
  selectTranscriptReportRunSequences,
  type TranscriptReportRunIndex,
} from "./session-transcript-report-runs.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";
import { storesWholeTranscript } from "./transcript-v2-read.js";
import { createTranscriptQueryCache } from "./transcript-v2-reads.js";

type CustomTranscriptSelection = { type: string; candidates: Set<number> };

function readIndexedTranscriptHeader(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
) {
  if (isPostgresSqlConnection(database.db)) {
    return undefined;
  }
  const db = getSessionKysely(database.db);
  const events = db.selectFrom("transcript_events").where("session_id", "=", sessionId);
  const untypedIdentity = db
    .selectFrom("transcript_event_identities")
    .select("seq")
    .where("session_id", "=", sessionId)
    .where("event_type", "is", null);
  const index = executeSqliteQueryTakeFirstSync(
    database.db,
    selectSessionTranscriptIndexStatus(database.db, sessionId)
      .select("state.leaf_event_id")
      .select(events.select("event_json").orderBy("seq", "asc").limit(1).as("header_json"))
      .select((eb) => eb.exists(untypedIdentity).as("has_untyped_identity")),
  );
  if (
    !index ||
    index.needs_reconcile ||
    index.has_untyped_identity ||
    index.leaf_event_id === null ||
    !index.header_json
  ) {
    return undefined;
  }
  const header = findSessionTranscriptHeader([JSON.parse(index.header_json)]);
  if (!header) {
    return undefined;
  }
  assertCurrentSessionTranscriptHeader(header);
  return { db, leafEventId: index.leaf_event_id };
}

function isPlainRewind(facts: SessionTranscriptReportFacts, targetId: string | null) {
  return (
    facts.kind === "leaf" &&
    facts.entry.targetId === targetId &&
    facts.entry.appendParentId === undefined &&
    facts.entry.appendMode === undefined
  );
}

export function readIndexedCustomBranchSequences(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  leafEntryId: string | null,
  customType: string,
  beforeEventSeq?: number,
): number[] | undefined {
  const indexed = readIndexedTranscriptHeader(database, sessionId);
  if (!indexed) {
    return undefined;
  }
  if (leafEntryId === null) {
    return [];
  }
  const { db } = indexed;
  const leaf = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("transcript_event_identities as identity")
      .innerJoin("session_transcript_active_events as active", (join) =>
        join
          .onRef("active.session_id", "=", "identity.session_id")
          .onRef("active.event_seq", "=", "identity.seq"),
      )
      .innerJoin("transcript_events as event", (join) =>
        join
          .onRef("event.session_id", "=", "identity.session_id")
          .onRef("event.seq", "=", "identity.seq"),
      )
      .select(["identity.seq", "active.active_position", "event.event_json"])
      .select((eb) =>
        jsonExtractText(database.db, eb.ref("event.navigation_json"), "report").as("report_json"),
      )
      .where("identity.session_id", "=", sessionId)
      .where("identity.event_id", "=", leafEntryId)
      .$if(beforeEventSeq !== undefined, (query) =>
        query.where("identity.seq", "<", beforeEventSeq!),
      ),
  );
  if (!leaf) {
    return undefined;
  }
  if (readPayloadFacts(leaf).facts.kind !== "canonical") {
    return undefined;
  }
  // Only use the active-event index when the prefix through leaf.seq is a single
  // unbroken raw parent_id chain (e0 <- e1 <- ... <- leaf) with strictly increasing
  // seq and no labels or off-path entries except plain rewinds. That guarantees exact
  // ancestry parity with SessionEntryNavigation even across opaque links and resets.
  const prefixCheck = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("transcript_event_identities")
      .select((eb) => [
        eb.fn.countAll<number>().as("identity_count"),
        eb.fn
          .countAll<number>()
          .filterWhere("event_type", "not in", ["label", "reset"])
          .as("plain_count"),
        eb
          .exists(
            db
              .selectFrom("transcript_event_identities")
              .select("seq")
              .where("session_id", "=", sessionId)
              .where("seq", "<=", leaf.seq)
              .where("event_type", "in", ["leaf", "label"]),
          )
          .as("has_control_or_label"),
        eb
          .exists(
            db
              .selectFrom("session_transcript_active_events as cur")
              .innerJoin("transcript_event_identities as cur_id", (join) =>
                join
                  .onRef("cur_id.session_id", "=", "cur.session_id")
                  .onRef("cur_id.seq", "=", "cur.event_seq"),
              )
              .leftJoin("session_transcript_active_events as prev", (join) =>
                join
                  .onRef("prev.session_id", "=", "cur.session_id")
                  .on("prev.active_position", "=", (joinEb) =>
                    joinEb(joinEb.ref("cur.active_position"), "-", 1),
                  ),
              )
              .leftJoin("transcript_event_identities as prev_id", (join) =>
                join
                  .onRef("prev_id.session_id", "=", "prev.session_id")
                  .onRef("prev_id.seq", "=", "prev.event_seq"),
              )
              .select("cur.active_position")
              .where("cur.session_id", "=", sessionId)
              .where("cur.active_position", "<=", leaf.active_position)
              .where((inner) =>
                inner.or([
                  inner("cur.event_seq", ">", leaf.seq),
                  inner.and([
                    inner("cur.active_position", "=", 0),
                    inner("cur_id.parent_id", "is not", null),
                  ]),
                  inner.and([
                    inner("cur.active_position", ">", 0),
                    inner.or([
                      inner("prev_id.event_id", "is", null),
                      inner("cur_id.parent_id", "is", null),
                      inner("cur_id.parent_id", "!=", inner.ref("prev_id.event_id")),
                      inner("cur_id.seq", "<=", inner.ref("prev_id.seq")),
                    ]),
                  ]),
                ]),
              ),
          )
          .as("has_non_linear_parent"),
      ])
      .where("session_id", "=", sessionId)
      .where("seq", "<=", leaf.seq)
      .where("event_type", "!=", "session"),
  );
  if (!prefixCheck || prefixCheck.has_non_linear_parent) {
    return undefined;
  }
  const rewound =
    prefixCheck.identity_count !== leaf.active_position + 1 || prefixCheck.has_control_or_label;
  if (rewound) {
    if (prefixCheck.plain_count !== leaf.seq) {
      return undefined;
    }
    const returns = iterateSqliteQuerySync(
      database.db,
      db
        .selectFrom("session_transcript_active_events as active")
        .innerJoin("transcript_event_identities as identity", (join) =>
          join
            .onRef("identity.session_id", "=", "active.session_id")
            .onRef("identity.seq", "=", "active.event_seq"),
        )
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "active.session_id")
            .on("event.seq", "=", (eb) => eb(eb.ref("active.event_seq"), "-", 1)),
        )
        .leftJoin("session_transcript_active_events as previous", (join) =>
          join
            .onRef("previous.session_id", "=", "event.session_id")
            .onRef("previous.event_seq", "=", "event.seq"),
        )
        .select(["event.seq", "event.event_json", "identity.parent_id", "identity.event_id"])
        .select((eb) =>
          jsonExtractText(database.db, eb.ref("event.navigation_json"), "report").as("report_json"),
        )
        .where("active.session_id", "=", sessionId)
        .where("active.active_position", "<=", leaf.active_position)
        .where("event.seq", ">", 0)
        .where("previous.event_seq", "is", null),
    );
    for (const row of returns) {
      const { facts } = readPayloadFacts(row);
      if (isPlainRewind(facts, row.parent_id)) {
        continue;
      }
      if (
        facts.kind !== "canonical" ||
        facts.entry.type !== "message" ||
        facts.entry.parentId !== row.parent_id ||
        row.seq + 2 >= leaf.seq
      ) {
        return undefined;
      }
      const [side, marker] = executeSqliteQuerySync(
        database.db,
        db
          .selectFrom("transcript_events")
          .select(["seq", "event_json"])
          .select((eb) =>
            jsonExtractText(database.db, eb.ref("navigation_json"), "report").as("report_json"),
          )
          .where("session_id", "=", sessionId)
          .where("seq", "in", [row.seq + 1, row.seq + 2])
          .orderBy("seq"),
      ).rows;
      const selected = side && readPayloadFacts(side).facts;
      if (
        selected?.kind !== "canonical" ||
        selected.entry.type !== "message" ||
        selected.entry.appendMode !== "side" ||
        selected.entry.id !== row.event_id ||
        selected.entry.parentId !== row.parent_id ||
        !marker ||
        !isPlainRewind(readPayloadFacts(marker).facts, row.event_id)
      ) {
        return undefined;
      }
    }
  }
  const rows = iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("transcript_event_identities as identity")
      .innerJoin("session_transcript_active_events as active", (join) =>
        join
          .onRef("active.session_id", "=", "identity.session_id")
          .onRef("active.event_seq", "=", "identity.seq"),
      )
      .innerJoin("transcript_events as event", (join) =>
        join
          .onRef("event.session_id", "=", "identity.session_id")
          .onRef("event.seq", "=", "identity.seq"),
      )
      .select(["identity.seq", "identity.event_id", "event.event_json"])
      .select((eb) => [
        jsonExtractText(database.db, eb.ref("event.navigation_json"), "report").as("report_json"),
        jsonExtractText(database.db, eb.ref("event.navigation_json"), "navigation").as(
          "navigation_hint_json",
        ),
      ])
      .where("identity.session_id", "=", sessionId)
      .where("identity.event_type", "=", "custom")
      .where("active.active_position", "<=", leaf.active_position)
      .$if(beforeEventSeq !== undefined, (query) =>
        query.where("identity.seq", "<", beforeEventSeq!),
      )
      .orderBy("active.active_position", "asc"),
  );
  const sequences: number[] = [];
  for (const row of rows) {
    const { facts, identity } = readPayloadFacts(row);
    const id = "entry" in facts ? facts.entry.id : "id" in facts ? facts.id : undefined;
    if (rewound && id !== row.event_id) {
      return undefined;
    }
    if (facts.kind !== "canonical" || facts.entry.type !== "custom") {
      continue;
    }
    if (facts.entry.appendMode === "side" && row.seq < leaf.seq) {
      return undefined;
    }
    const hint = asOptionalRecord(
      row.event_json !== null
        ? identity
        : row.navigation_hint_json == null
          ? undefined
          : JSON.parse(row.navigation_hint_json),
    );
    const storedType = hint?.customType;
    if (storedType === customType || typeof storedType !== "string") {
      sequences.push(row.seq);
    }
  }
  return sequences;
}

function selectCustomReportCandidates(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
) {
  return getSessionKysely(database.db)
    .selectFrom("transcript_event_identities as identity")
    .innerJoin("transcript_events as event", (join) =>
      join
        .onRef("event.session_id", "=", "identity.session_id")
        .onRef("event.seq", "=", "identity.seq"),
    )
    .select(["event.seq", "event.event_json"])
    .select((eb) =>
      jsonExtractText(database.db, eb.ref("event.navigation_json"), "report").as("report_json"),
    )
    .where("identity.session_id", "=", sessionId)
    .where("identity.event_type", "=", "custom_message");
}

export type TranscriptReportRunRecorder = {
  generation: string | null | undefined;
  readRunId: (seq: number) => string | undefined;
  record?: (index: TranscriptReportRunIndex) => void;
};

export function readIndexedTranscriptReport(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  selection: Extract<TranscriptReportSelection, { kind: "custom" }>,
  readEvent: (seq: number) => Record<string, unknown> | undefined,
  runs?: TranscriptReportRunRecorder,
): PreparedTranscriptReport | undefined {
  const indexed = readIndexedTranscriptHeader(database, sessionId);
  if (!indexed) {
    return undefined;
  }
  const { db, leafEventId } = indexed;
  const prepared = { appendParentId: leafEventId, suppressed: false };
  if (selection.customTypes.length === 0) {
    return { ...prepared, latest: undefined };
  }
  const runId = selection.customRunId;
  const generation = runId === undefined ? undefined : runs?.generation;
  const indexedThrough = generation
    ? readTranscriptReportRunCoverage(database, sessionId, generation)
    : undefined;
  const candidates = (
    filter: (
      query: ReturnType<typeof selectCustomReportCandidates>,
    ) => ReturnType<typeof selectCustomReportCandidates>,
  ) =>
    iterateSqliteQuerySync(
      database.db,
      filter(selectCustomReportCandidates(database, sessionId)).orderBy("identity.seq", "desc"),
    );
  const tail = candidates((query) =>
    indexedThrough === undefined ? query : query.where("identity.seq", ">", indexedThrough),
  );
  const record =
    runs?.record && storesWholeTranscript(database.db, sessionId) ? runs.record : undefined;
  const entries =
    generation && runs && runId !== undefined
      ? (function* () {
          const recorder = record
            ? recordCustomReportEntries(tail, selection.customTypes, runs.readRunId)
            : undefined;
          yield* recorder ? recorder.entries() : readCustomReportEntries(tail);
          if (indexedThrough !== undefined) {
            yield* readCustomReportEntries(
              candidates((query) =>
                query.where(
                  "identity.seq",
                  "in",
                  selectTranscriptReportRunSequences(database, sessionId, runId),
                ),
              ),
            );
          }
          const recorded = recorder?.finish();
          if (record && recorded) {
            record({ generation, replace: indexedThrough === undefined, ...recorded });
          }
        })()
      : readCustomReportEntries(tail);
  const match = findLatestCustomReport(entries, readEvent, selection);
  if (!match) {
    return { ...prepared, latest: undefined };
  }
  const branch = executeSqliteQueryTakeFirstSync(
    database.db,
    db
      .selectFrom("session_transcript_active_events as active")
      .select("active.event_seq")
      .where("active.session_id", "=", sessionId)
      .where("active.event_seq", "=", match.seq)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("transcript_event_identities as child")
              .leftJoin("transcript_event_identities as parent", (join) =>
                join
                  .onRef("parent.session_id", "=", "child.session_id")
                  .onRef("parent.event_id", "=", "child.parent_id"),
              )
              .select("child.seq")
              .where("child.session_id", "=", sessionId)
              .where("child.seq", ">", match.seq)
              .where("child.parent_id", "is not", null)
              .where("parent.event_id", "is", null),
          ),
        ),
      ),
  );
  return branch ? { ...prepared, latest: match.report } : undefined;
}

export function readTranscriptReportNavigation(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  beforeEventSeq?: number,
  customSelection?: CustomTranscriptSelection,
) {
  const rows = iterateTranscriptPayloadRows(
    database.db,
    sessionId,
    (page) =>
      page.select("event_json").select((eb) => {
        const metadata = eb.ref("navigation_json");
        const report = jsonExtractText(database.db, metadata, "report");
        if (!customSelection || isPostgresSqlConnection(database.db)) {
          return report.as("report_json");
        }
        const hintPath = eb
          .case()
          .when(
            eb.fn<string>("json_extract", [metadata, eb.val("$.report.entry.type")]),
            "=",
            "custom",
          )
          .then("$.navigation")
          // SQLite's append position never selects a value. Ordinary reports need no hint.
          .else("$[#]")
          .end();
        /* kysely-allow-raw: SQLite's multi-path JSON projection keeps the hint object and its duplicate members intact. */
        return eb
          .case()
          .when("navigation_json", "is", null)
          .then(null)
          .when("event_json", "is not", null)
          .then(report)
          .else(eb.fn<string>("json_extract", [metadata, eb.val("$.report"), hintPath]))
          .end()
          .as("report_and_navigation_json");
      }),
    { throughSeq: beforeEventSeq === undefined ? undefined : beforeEventSeq - 1 },
  );
  return buildTranscriptReportNavigation(rows, customSelection);
}

type ReportPayloadRow = {
  seq: number;
  event_json: string | null;
  report_json?: string | null;
  report_and_navigation_json?: string | null;
};

export function buildTranscriptReportNavigation(
  rows: Iterable<ReportPayloadRow>,
  customSelection?: CustomTranscriptSelection,
) {
  return new TranscriptReportNavigation(
    readReportFacts(rows, customSelection),
    customSelection ? "custom-branch" : "report",
  );
}

function readPayloadFacts(row: ReportPayloadRow) {
  if (row.event_json !== null) {
    const event: unknown = JSON.parse(row.event_json);
    return { event, facts: projectSessionTranscriptReportFacts(event), identity: event };
  }
  let report: unknown;
  let identity: unknown;
  if (row.report_and_navigation_json != null) {
    const [stored, hint]: [unknown, unknown?] = JSON.parse(row.report_and_navigation_json);
    // A legacy string-valued report was returned as unquoted text by json_extract.
    report = typeof stored === "string" ? JSON.parse(stored) : stored;
    identity = hint;
  } else {
    report = row.report_json == null ? undefined : JSON.parse(row.report_json);
  }
  const facts = decodeSessionTranscriptReportFacts(report);
  if (!facts) {
    throw new Error("Invalid compressed transcript report facts");
  }
  return { event: undefined, facts, identity };
}

function recordCustomReportEntries(
  rows: Iterable<ReportPayloadRow>,
  customTypes: readonly string[],
  readRunId: (seq: number) => string | undefined,
) {
  let through: number | undefined;
  let runs: TranscriptReportRunIndex["runs"] | undefined = [];
  const otherTypes: number[] = [];
  const read = (seq: number) => {
    try {
      return readRunId(seq);
    } catch (error) {
      if (!isUnreadableTranscriptError(error)) {
        throw error;
      }
      runs = undefined;
      return undefined;
    }
  };
  return {
    *entries() {
      for (const row of rows) {
        through ??= row.seq;
        const { event, facts } = readPayloadFacts(row);
        if (facts.kind !== "canonical" || facts.entry.type !== "custom_message") {
          continue;
        }
        const { customType } = facts.entry;
        let customRunId = readCustomReportRunId(event);
        if (event === undefined && runs) {
          if (customType === undefined || !customTypes.includes(customType)) {
            otherTypes.push(row.seq);
          } else {
            customRunId = read(row.seq);
          }
        }
        if (customRunId !== undefined) {
          runs?.push({ seq: row.seq, runId: customRunId });
        }
        yield { seq: row.seq, customType, customRunId };
      }
    },
    finish(): Pick<TranscriptReportRunIndex, "through" | "runs"> | undefined {
      for (const seq of otherTypes) {
        const runId = runs && read(seq);
        if (runId !== undefined) {
          runs?.push({ seq, runId });
        }
      }
      return runs && { through, runs };
    },
  };
}

function* readCustomReportEntries(rows: Iterable<ReportPayloadRow>) {
  for (const row of rows) {
    const { event, facts } = readPayloadFacts(row);
    if (facts.kind === "canonical" && facts.entry.type === "custom_message") {
      yield {
        seq: row.seq,
        customType: facts.entry.customType,
        customRunId: readCustomReportRunId(event),
      };
    }
  }
}

function* readReportFacts(
  rows: Iterable<ReportPayloadRow>,
  customSelection?: CustomTranscriptSelection,
) {
  let hasRows = false;
  let header: ReturnType<typeof findSessionTranscriptHeader>;
  for (const row of rows) {
    hasRows = true;
    const { event, facts, identity } = readPayloadFacts(row);
    if (row.event_json !== null && !header) {
      header = findSessionTranscriptHeader([event]);
      if (header) {
        assertCurrentSessionTranscriptHeader(header);
      }
    }
    if (customSelection && facts.kind === "canonical" && facts.entry.type === "custom") {
      const type = asOptionalRecord(identity)?.customType;
      if (typeof type !== "string" || type === customSelection.type) {
        customSelection.candidates.add(row.seq);
      }
    }
    yield { seq: row.seq, facts, event };
  }
  if (hasRows) {
    assertCurrentSessionTranscriptHeader(header);
  }
}

const getReportEventReader = createTranscriptQueryCache((db: EngineConnection) =>
  prepareSqliteQueryTakeFirstSync<{ sessionId: string; seq: number }, { event_json: string }>(
    db,
    (parameter) =>
      getSessionKysely(db)
        .selectFrom("transcript_events")
        .select(transcriptEventJsonSql(db).as("event_json"))
        .where(
          "session_id",
          "=",
          parameter((params) => params.sessionId),
        )
        .where(
          "seq",
          "=",
          parameter((params) => params.seq),
        ),
  ),
);

export function readTranscriptReportEvent(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  seq: number,
) {
  const row = getReportEventReader(database.db)({ sessionId, seq });
  const event: unknown = row ? JSON.parse(row.event_json) : undefined;
  return asOptionalRecord(event);
}

const SPARSE_BODY_BATCH_SIZE = 256;

export function* readTranscriptReportEvents(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  sequences: Iterable<number>,
): IterableIterator<Record<string, unknown>> {
  type SequenceRange = { firstSeq: number; lastSeq: number };
  let readRange: ((range: SequenceRange) => Iterable<{ event_json: string }>) | undefined;

  function* decode(rows: Iterable<{ event_json: string }>) {
    for (const row of rows) {
      const event = asOptionalRecord(JSON.parse(row.event_json));
      if (event) {
        yield event;
      }
    }
  }

  // Buffer only sequence numbers. Decode each body as the consumer requests it.
  const sparse: number[] = [];
  function* flushSparse() {
    const first = sparse[0];
    if (first === undefined) {
      return;
    }
    if (sparse.length === 1) {
      const event = readTranscriptReportEvent(database, sessionId, first);
      if (event) {
        yield event;
      }
    } else {
      const query = getSessionKysely(database.db)
        .selectFrom("transcript_events")
        .select(transcriptEventJsonSql(database.db).as("event_json"))
        .where("session_id", "=", sessionId)
        .where("seq", "in", sqliteNumberSet(sparse))
        .orderBy("seq", "asc");
      yield* decode(iterateSqliteQuerySync(database.db, query));
    }
    sparse.length = 0;
  }

  function* readRun({ firstSeq, lastSeq }: SequenceRange) {
    if (firstSeq === lastSeq) {
      const previous = sparse.at(-1);
      // IN returns each row once, so split before a repeat or a change of direction.
      if (
        sparse.length === SPARSE_BODY_BATCH_SIZE ||
        (previous !== undefined && firstSeq <= previous)
      ) {
        yield* flushSparse();
      }
      sparse.push(firstSeq);
      return;
    }
    if (sparse.length) {
      yield* flushSparse();
    }
    readRange ??= prepareSqliteQueryIterator<SequenceRange, { event_json: string }>(
      database.db,
      (parameter) =>
        getSessionKysely(database.db)
          .selectFrom("transcript_events")
          .select(transcriptEventJsonSql(database.db).as("event_json"))
          .where("session_id", "=", sessionId)
          .where(
            "seq",
            ">=",
            parameter((range) => range.firstSeq),
          )
          .where(
            "seq",
            "<=",
            parameter((range) => range.lastSeq),
          )
          .orderBy("seq", "asc"),
    );
    yield* decode(readRange({ firstSeq, lastSeq }));
  }

  let run: SequenceRange | undefined;
  for (const seq of sequences) {
    if (run && seq === run.lastSeq + 1) {
      run.lastSeq = seq;
      continue;
    }
    if (run) {
      yield* readRun(run);
    }
    run = { firstSeq: seq, lastSeq: seq };
  }
  if (run) {
    yield* readRun(run);
  }
  yield* flushSparse();
}
