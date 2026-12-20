import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonExtractText, jsonValid } from "../../infra/database-engine/json-values.js";
import {
  createSqliteQueryCache,
  iterateSqliteQuerySync,
  prepareSqliteQueryIterator,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import {
  assertCurrentSessionTranscriptHeader,
  findSessionTranscriptHeader,
} from "./session-entry-codec.js";
import { iterateTranscriptPayloadRows } from "./session-transcript-read-bytes.js";
import {
  decodeSessionTranscriptReportFacts,
  projectSessionTranscriptReportFacts,
  type SessionTranscriptReportFacts,
} from "./session-transcript-report-facts.js";
import { TranscriptReportNavigation } from "./session-transcript-report-policy.js";
import { transcriptEventJsonSql } from "./transcript-payload.js";

type CustomTranscriptSelection = { type: string; candidates: Set<number> };

function readReportCandidates(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  includeTail: boolean,
) {
  // Compressed facts need validation even when the requested report is absent.
  // Skip only valid, plain messages with a stored final type.
  const db = getSessionKysely(database.db);
  const rows = iterateSqliteQuerySync(
    database.db,
    db
      .selectFrom("transcript_events")
      .select(["seq", "event_json"])
      .select((eb) =>
        jsonExtractText(database.db, eb.ref("navigation_json"), "report").as("report_json"),
      )
      .where("session_id", "=", sessionId)
      .where((eb) => {
        const required = eb.or([
          eb("event_json", "is", null),
          eb("navigation_last_type", "is", null),
          eb("navigation_last_type", "!=", "message"),
          eb(jsonValid(database.db, eb.ref("event_json")), "=", 0),
        ]);
        if (!includeTail) {
          return required;
        }
        // A control record at the tail needs the full branch reader. A null upper
        // bound prevents a second pass over compressed facts in that case.
        const last = db
          .selectFrom("transcript_events")
          .select((tail) =>
            tail
              .case()
              .when("navigation_last_type", "=", "message")
              .then(tail.ref("seq"))
              .end()
              .as("last_message_seq"),
          )
          .where("session_id", "=", sessionId)
          .orderBy("seq", "desc")
          .limit(1);
        return eb("seq", "<=", last).and(required.or("seq", "=", last));
      })
      .orderBy("seq", includeTail ? "desc" : "asc"),
  );
  return readReportFacts(rows, undefined, includeTail);
}

export function readUnconditionalReportParent(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): string | undefined {
  if (isPostgresSqlConnection(database.db)) {
    return undefined;
  }
  // Check the tail before decoding older compressed facts. Both canonical
  // messages and opaque parent links set appendParentId, even on a side branch.
  let parent: string | undefined;
  for (const { facts } of readReportCandidates(database, sessionId, true)) {
    if (parent !== undefined) {
      continue;
    }
    if (facts.kind === "link") {
      parent = facts.id;
    } else if (facts.kind === "canonical" && facts.entry.type === "message") {
      parent = facts.entry.id;
    } else {
      return undefined;
    }
  }
  return parent;
}

export function canRuleOutTranscriptReport(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  customTypes: readonly string[],
): boolean {
  if (isPostgresSqlConnection(database.db)) {
    return false;
  }
  let scanned = false;
  for (const { facts } of readReportCandidates(database, sessionId, false)) {
    scanned = true;
    if (
      facts.kind === "canonical" &&
      facts.entry.type === "custom_message" &&
      customTypes.includes(facts.entry.customType)
    ) {
      return false;
    }
  }
  return scanned;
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

function* readReportFacts(
  rows: Iterable<ReportPayloadRow>,
  customSelection?: CustomTranscriptSelection,
  newestFirst = false,
) {
  function compressedFacts(report: unknown): SessionTranscriptReportFacts {
    const facts = decodeSessionTranscriptReportFacts(report);
    if (!facts) {
      throw new Error("Invalid compressed transcript report facts");
    }
    return facts;
  }
  let hasRows = false;
  let header: ReturnType<typeof findSessionTranscriptHeader>;
  for (const row of rows) {
    hasRows = true;
    const event: unknown = row.event_json === null ? undefined : JSON.parse(row.event_json);
    if (row.event_json !== null && (!header || newestFirst)) {
      // The first stored header is authoritative in either scan direction.
      header = findSessionTranscriptHeader([event]) ?? header;
      if (header && !newestFirst) {
        assertCurrentSessionTranscriptHeader(header);
      }
    }
    let facts: SessionTranscriptReportFacts;
    let identity = event;
    if (row.event_json !== null) {
      facts = projectSessionTranscriptReportFacts(event);
    } else if (row.report_and_navigation_json != null) {
      const [report, hint]: [unknown, unknown?] = JSON.parse(row.report_and_navigation_json);
      // A legacy string-valued report was returned as unquoted text by json_extract.
      facts = compressedFacts(typeof report === "string" ? JSON.parse(report) : report);
      identity = hint;
    } else {
      facts = compressedFacts(row.report_json == null ? undefined : JSON.parse(row.report_json));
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
