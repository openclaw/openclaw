import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonExtractText } from "../../infra/database-engine/json-values.js";
import {
  createSqliteQueryCache,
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

export function buildTranscriptReportNavigation(
  rows: Iterable<{
    seq: number;
    event_json: string | null;
    report_json?: string | null;
    report_and_navigation_json?: string | null;
  }>,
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
  const navigation = new TranscriptReportNavigation(
    (function* () {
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
          const [report, hint]: [unknown, unknown?] = JSON.parse(row.report_and_navigation_json);
          // A legacy string-valued report was returned as unquoted text by json_extract.
          facts = compressedFacts(typeof report === "string" ? JSON.parse(report) : report);
          identity = hint;
        } else {
          facts = compressedFacts(
            row.report_json == null ? undefined : JSON.parse(row.report_json),
          );
        }
        if (customSelection && facts.kind === "canonical" && facts.entry.type === "custom") {
          const type = asOptionalRecord(identity)?.customType;
          if (typeof type !== "string" || type === customSelection.type) {
            customSelection.candidates.add(row.seq);
          }
        }
        yield { seq: row.seq, facts };
      }
    })(),
  );
  if (hasRows) {
    assertCurrentSessionTranscriptHeader(header);
  }
  return navigation;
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
