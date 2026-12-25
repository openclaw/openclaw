import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonExtractText } from "../../infra/database-engine/json-values.js";
import {
  createSqliteQueryCache,
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
  prepareSqliteQueryIterator,
  prepareSqliteQueryTakeFirstSync,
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
import { selectSessionTranscriptIndexStatus } from "./session-transcript-index.js";
import { iterateTranscriptPayloadRows } from "./session-transcript-read-bytes.js";
import {
  decodeSessionTranscriptReportFacts,
  projectSessionTranscriptReportFacts,
} from "./session-transcript-report-facts.js";
import {
  findLatestCustomReport,
  readCustomReportRunId,
  TranscriptReportNavigation,
} from "./session-transcript-report-policy.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";

type CustomTranscriptSelection = { type: string; candidates: Set<number> };

function selectUntypedIdentity(database: Pick<OpenClawAgentDatabase, "db">, sessionId: string) {
  return getSessionKysely(database.db)
    .selectFrom("transcript_event_identities")
    .select("seq")
    .where("session_id", "=", sessionId)
    .where("event_type", "is", null);
}

export function readIndexedTranscriptReport(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  selection: Extract<TranscriptReportSelection, { kind: "custom" }>,
  readEvent: (seq: number) => Record<string, unknown> | undefined,
): PreparedTranscriptReport | undefined {
  if (isPostgresSqlConnection(database.db)) {
    return undefined;
  }
  const db = getSessionKysely(database.db);
  const events = db.selectFrom("transcript_events").where("session_id", "=", sessionId);
  const index = executeSqliteQueryTakeFirstSync(
    database.db,
    selectSessionTranscriptIndexStatus(database.db, sessionId)
      .select("state.leaf_event_id")
      .select(events.select("event_json").orderBy("seq", "asc").limit(1).as("header_json"))
      .select((eb) =>
        eb.exists(selectUntypedIdentity(database, sessionId)).as("has_untyped_identity"),
      ),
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
  const prepared = { appendParentId: index.leaf_event_id, suppressed: false };
  if (selection.customTypes.length === 0) {
    return { ...prepared, latest: undefined };
  }
  const candidates = iterateSqliteQuerySync(
    database.db,
    db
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
      .where("identity.event_type", "=", "custom_message")
      .orderBy("identity.seq", "desc"),
  );
  const match = findLatestCustomReport(readCustomReportEntries(candidates), readEvent, selection);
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

export function readIndexedCustomBranchSequences(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  selection: { leafEntryId: string; customType: string; beforeEventSeq?: number },
): number[] | undefined {
  if (isPostgresSqlConnection(database.db)) {
    return undefined;
  }
  const status = executeSqliteQueryTakeFirstSync(
    database.db,
    selectSessionTranscriptIndexStatus(database.db, sessionId, { checkPositions: true }).select(
      (eb) => eb.exists(selectUntypedIdentity(database, sessionId)).as("has_untyped_identity"),
    ),
  );
  if (!status || status.needs_reconcile || status.has_untyped_identity) {
    return undefined;
  }
  const active = getSessionKysely(database.db)
    .selectFrom("transcript_event_identities as identity")
    .innerJoin("session_transcript_active_events as active", (join) =>
      join
        .onRef("active.session_id", "=", "identity.session_id")
        .onRef("active.event_seq", "=", "identity.seq"),
    )
    .where("identity.session_id", "=", sessionId);
  const leaf = executeSqliteQueryTakeFirstSync(
    database.db,
    active
      .select(["identity.seq", "active.active_position"])
      .where("identity.event_id", "=", selection.leafEntryId),
  );
  if (!leaf || (selection.beforeEventSeq !== undefined && leaf.seq >= selection.beforeEventSeq)) {
    return undefined;
  }
  const rows = iterateSqliteQuerySync(
    database.db,
    active
      .leftJoin("session_transcript_active_event_facts as facts", (join) =>
        join
          .onRef("facts.session_id", "=", "identity.session_id")
          .onRef("facts.seq", "=", "identity.seq"),
      )
      .select(["identity.seq", "active.active_position", "facts.dependency_navigation_json"])
      .where("identity.event_type", "=", "custom"),
  );
  const matches: { seq: number; position: number }[] = [];
  for (const row of rows) {
    if (row.active_position > leaf.active_position) {
      continue;
    }
    if (row.dependency_navigation_json === null) {
      return undefined;
    }
    const identity: unknown = JSON.parse(row.dependency_navigation_json);
    const type = asOptionalRecord(identity)?.customType;
    if (typeof type !== "string" || type === selection.customType) {
      matches.push({ seq: row.seq, position: row.active_position });
    }
  }
  return matches.toSorted((left, right) => left.position - right.position).map(({ seq }) => seq);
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

const getReportEventReader = createSqliteQueryCache((db: EngineConnection) =>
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

export function* readTranscriptReportEvents(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  sequences: Iterable<number>,
): IterableIterator<Record<string, unknown>> {
  type SequenceRange = { firstSeq: number; lastSeq: number };
  let readRange: ((range: SequenceRange) => Iterable<{ event_json: string }>) | undefined;

  function* readRun({ firstSeq, lastSeq }: SequenceRange) {
    if (firstSeq === lastSeq) {
      const event = readTranscriptReportEvent(database, sessionId, firstSeq);
      if (event) {
        yield event;
      }
      return;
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
    for (const row of readRange({ firstSeq, lastSeq })) {
      const event = asOptionalRecord(JSON.parse(row.event_json));
      if (event) {
        yield event;
      }
    }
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
}
