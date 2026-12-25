import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonExtractText, jsonValid } from "../../infra/database-engine/json-values.js";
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
import {
  assertCurrentSessionTranscriptHeader,
  findSessionTranscriptHeader,
} from "./session-entry-codec.js";
import { selectSessionTranscriptIndexStatus } from "./session-transcript-index.js";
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
  tail?: { seq: number; linear: boolean },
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
        if (tail?.linear) {
          return eb("seq", "in", [0, tail.seq]);
        }
        const required = eb.or([
          eb("event_json", "is", null),
          eb("navigation_last_type", "is", null),
          eb("navigation_last_type", "!=", "message"),
          eb(jsonValid(database.db, eb.ref("event_json")), "=", 0),
        ]);
        return tail ? required.or("seq", "=", tail.seq) : required;
      })
      .orderBy("seq", "asc"),
  );
  return readReportFacts(rows);
}

export function readUnconditionalReportParent(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
): string | undefined {
  if (isPostgresSqlConnection(database.db)) {
    return undefined;
  }
  const controls = getSessionKysely(database.db)
    .selectFrom("transcript_event_identities")
    .select("seq")
    .where("session_id", "=", sessionId)
    .where("event_type", "in", ["leaf", "branch_summary", "compaction", "reset"]);
  const tail = executeSqliteQueryTakeFirstSync(
    database.db,
    selectSessionTranscriptIndexStatus(database.db, sessionId)
      .innerJoin("transcript_events as tail", (join) =>
        join.on("tail.session_id", "=", sessionId).onRef("tail.seq", "=", "latest.seq"),
      )
      .where("tail.navigation_last_type", "=", "message")
      .select(["state.active_event_count", "state.leaf_event_id"])
      .select((eb) => eb.exists(controls).as("has_controls")),
  );
  if (!tail) {
    return undefined;
  }
  const linear =
    !tail.needs_reconcile && !tail.has_controls && tail.active_event_count === tail.latestSeq;
  let parent: string | undefined;
  for (const { seq, facts, event } of readReportCandidates(database, sessionId, {
    seq: tail.latestSeq,
    linear,
  })) {
    if (seq !== tail.latestSeq) {
      if (linear && !findSessionTranscriptHeader([event])) {
        return undefined;
      }
    } else if (facts.kind === "canonical" && facts.entry.type === "message") {
      if (linear && facts.entry.appendMode === "side") {
        return undefined;
      }
      parent = facts.entry.id;
    } else if (facts.kind === "link") {
      parent = facts.id;
    }
  }
  return !linear || parent === tail.leaf_event_id ? parent : undefined;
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
  for (const { facts } of readReportCandidates(database, sessionId)) {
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
        const entryType = eb.fn<string>("json_extract", [metadata, eb.val("$.report.entry.type")]);
        const withHint = (path: string) =>
          eb.fn<string>("json_extract", [metadata, eb.val("$.report"), eb.val(path)]);
        return eb
          .case()
          .when("navigation_json", "is", null)
          .then(null)
          .when("event_json", "is not", null)
          .then(report)
          .else(
            eb
              .case(entryType)
              // Multi-path extraction keeps duplicate members of the custom hint intact.
              .when("custom")
              .then(withHint("$.navigation"))
              .when("message")
              .then(report)
              // Keep the absent hint for legacy reports, including string-valued facts.
              .else(withHint("$[#]"))
              .end(),
          )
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
    if (row.event_json !== null && !header) {
      header = findSessionTranscriptHeader([event]);
      if (header) {
        assertCurrentSessionTranscriptHeader(header);
      }
    }
    let facts: SessionTranscriptReportFacts;
    let identity = event;
    if (row.event_json !== null) {
      facts = projectSessionTranscriptReportFacts(event);
    } else if (row.report_and_navigation_json != null) {
      const value: unknown = JSON.parse(row.report_and_navigation_json);
      const report: unknown = Array.isArray(value) ? value[0] : value;
      // A legacy string-valued report was returned as unquoted text by json_extract.
      facts = compressedFacts(typeof report === "string" ? JSON.parse(report) : report);
      identity = Array.isArray(value) ? value[1] : undefined;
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
