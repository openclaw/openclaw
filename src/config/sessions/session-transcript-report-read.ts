import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  jsonExtractText,
  jsonPathValue,
  jsonType,
} from "../../infra/database-engine/json-values.js";
import {
  createSqliteQueryCache,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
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
      page
        .select((eb) => [
          "event_json",
          jsonExtractText(database.db, eb.ref("navigation_json"), "report").as("report_json"),
        ])
        .$if(customSelection !== undefined, (query) =>
          query.select((eb) =>
            eb
              .case()
              .when(
                eb.and([
                  eb("event_json", "is", null),
                  eb(
                    jsonPathValue(
                      database.db,
                      eb.ref("navigation_json"),
                      eb.val("$.report.entry.type"),
                    ),
                    "=",
                    "custom",
                  ),
                  eb(
                    jsonType(database.db, eb.ref("navigation_json"), ["navigation"]),
                    "=",
                    "object",
                  ),
                ]),
              )
              .then(jsonExtractText(database.db, eb.ref("navigation_json"), "navigation"))
              .else(null)
              .end()
              .as("custom_navigation"),
          ),
        ),
    { throughSeq: beforeEventSeq === undefined ? undefined : beforeEventSeq - 1 },
  );
  return buildTranscriptReportNavigation(rows, customSelection);
}

export function buildTranscriptReportNavigation(
  rows: Iterable<{
    seq: number;
    event_json: string | null;
    report_json: string | null;
    custom_navigation?: string | null;
  }>,
  customSelection?: CustomTranscriptSelection,
) {
  function compressedFacts(reportJson: string | null): SessionTranscriptReportFacts {
    const facts =
      reportJson === null ? undefined : decodeSessionTranscriptReportFacts(JSON.parse(reportJson));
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
        const facts =
          row.event_json === null
            ? compressedFacts(row.report_json)
            : projectSessionTranscriptReportFacts(event);
        if (customSelection && facts.kind === "canonical" && facts.entry.type === "custom") {
          // The payload writer keeps Unicode escapes inline. Parse the whole stored hint
          // so duplicate customType keys resolve as they do in the original event.
          const identity: unknown =
            row.event_json === null && row.custom_navigation
              ? JSON.parse(row.custom_navigation)
              : event;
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
